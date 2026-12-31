#!/usr/bin/env node
// 检查点独立面板（CheckpointsPanel，阶段 8）交互专项：真实组件 DOM + 受控模拟 bridge.checkpoints。
// 覆盖：
//   1. 可选 bridge.checkpoints 缺失或残缺时完全隐藏，零桥调用；
//   2. 默认收起不加载，展开才加载 list + preview；收起取消在途加载，迟到结果不写回；
//   3. 按回合 / 阶段 / 队员成果切换及下拉选择（含空分类、键盘 ArrowLeft/Right/Home/End）；
//   4. openAt 变化自动展开并精确匹配 (sourceTaskId, throughSeq)（不模糊回退），未命中提示失效且不默认恢复；
//      切任务不泄漏旧 openAt，带新 nonce 才再次触发；
//   5. 展示会话摘要、缺口（list + preview 去重）、文件差异（<details> 在 <label> 外）、冲突及原因、
//      外部操作状态及回执（单列强调不撤销、不重放）；
//   6. 文件默认全不选，仅 restorable 可选；按 sessionBlocked / codeBlocked / forkBlocked 独立禁用并展示原因；
//   7. 三种独立动作（分叉 / 恢复会话 / 恢复选中文件）确认后才 apply，Escape 可取消确认；
//      恢复会话不改代码、分叉不改源文件、均不自动执行；验证防重复提交；
//   8. 过期（apply 失败与刷新消失）、选项切换预览竞态、刷新竞态、切任务/卸载竞态、onRefresh 与新 taskId 触发 onSelect；
//   9. checkpoints.css 局部前缀、零硬编码颜色与裸 px 字号、明暗主题令牌与 390/720 窄宽适配，全部按钮 type="button"。
// 运行：node scripts/smoke-ui-checkpoints.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'outside-only'
})
const { window } = dom
const { document } = window

for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'CompositionEvent'
]) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = (fn) => window.setTimeout(() => fn(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => window.clearTimeout(id)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({
  matches: false,
  media,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() { return false }
})
window.HTMLElement.prototype.getClientRects = function () {
  return [{ width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24 }]
}
window.Element.prototype.getClientRects = window.HTMLElement.prototype.getClientRects
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}

const calls = { list: [], preview: [], apply: [] }
let mockApi = null
window.agentdeck = {}

const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    loader: 'tsx',
    contents: `
      import { createElement, act } from 'react'
      import { createRoot } from 'react-dom/client'
      import { CheckpointsPanel } from './src/renderer/src/components/task/CheckpointsPanel'
      window.harness = { createElement, act, createRoot, CheckpointsPanel }
    `
  },
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'iife',
  loader: { '.css': 'empty' }
})
window.eval(outputFiles[0].text)

const { createElement, act, createRoot, CheckpointsPanel } = window.harness
const host = document.getElementById('app')
let appRoot = createRoot(host)

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 4) => act(async () => {
  for (let i = 0; i < rounds; i++) await sleep(0)
})
const render = async (props) => {
  await act(async () => {
    appRoot.render(createElement(CheckpointsPanel, props))
    await sleep(0)
  })
  await settle()
}
const unmount = async () => {
  await act(async () => {
    appRoot.unmount()
    appRoot = createRoot(host)
  })
}
const click = async (node, label = '') => {
  assert.ok(node, `点击目标必须存在${label ? ` (${label})` : ''}`)
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(0)
  })
}
const toggleCheckbox = async (checkbox, label = '') => {
  assert.ok(checkbox, `复选框必须存在${label ? ` (${label})` : ''}`)
  await act(async () => {
    checkbox.click()
    await sleep(0)
  })
}
const selectValue = async (select, value) => {
  assert.ok(select, 'select 必须存在')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value)
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    await sleep(0)
  })
}
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const plain = (v) => JSON.parse(JSON.stringify(v))
const text = () => host.textContent ?? ''
const buttonByText = (label, scope = host) =>
  [...scope.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label))
const assertAllButtonsTyped = (tag) => {
  for (const btn of host.querySelectorAll('button')) {
    assert.equal(btn.getAttribute('type'), 'button', `${tag}: 按钮 "${btn.textContent?.trim()}" 必须声明 type="button"`)
  }
}

const samplePoints = [
  {
    id: 'cp-turn-4',
    kind: 'turn',
    label: '第 4 回合前 · 调整加载提示',
    sourceTaskId: 'task-1',
    stageTaskId: 'stage-3',
    stage: 3,
    sessionIndex: 5,
    throughSeq: 40,
    runId: 'run-5'
  },
  {
    id: 'cp-turn-2',
    kind: 'turn',
    label: '第 2 回合前 · 梳理权限接口',
    sourceTaskId: 'task-0',
    stageTaskId: 'stage-2',
    stage: 2,
    sessionIndex: 3,
    throughSeq: 18,
    runId: 'run-3'
  },
  {
    id: 'cp-stage-3',
    kind: 'stage',
    label: '阶段 3 入口 · 导出服务',
    sourceTaskId: 'task-1',
    stageTaskId: 'stage-3',
    stage: 3,
    sessionIndex: 4,
    throughSeq: 40,
    runId: 'run-4'
  },
  {
    id: 'cp-worker-7',
    kind: 'worker',
    label: '队员 码手 · 导出视图补丁',
    sourceTaskId: 'task-1',
    stageTaskId: 'stage-3',
    stage: 3,
    sessionIndex: 5,
    throughSeq: 55,
    workerTaskId: 'worker-7',
    runId: 'run-5'
  }
]

const makePreview = (checkpointId, patch = {}) => {
  const point = samplePoints.find((p) => p.id === checkpointId) ?? samplePoints[0]
  return {
    point,
    revision: `rev-${checkpointId}-1`,
    conversation: `上一条回复（${point.label}）· 已核对加载过程，等待确认提示文案。`,
    files: [
      {
        id: 'file-view',
        path: 'src/view.tsx',
        restorable: true,
        reason: '1 处编辑',
        diff: '− 正在同步\n+ 加载中'
      },
      {
        id: 'file-state',
        path: 'src/state.ts',
        restorable: false,
        reason: '后续有其他修改',
        diff: '− oldState\n+ concurrentState'
      }
    ],
    actions: [
      {
        id: 'act-1',
        kind: '通知发送',
        target: 'webhook.example/notify',
        scope: '外部频道',
        taskId: point.sourceTaskId,
        runId: point.runId ?? 'run-5',
        at: 1000,
        state: 'confirmed',
        receipt: '200 OK · msg-99'
      },
      {
        id: 'act-2',
        kind: '远端发布',
        target: 'sha256:abcdef1234567890fedcba',
        scope: 'sha256:11223344556677889900',
        taskId: point.sourceTaskId,
        runId: point.runId ?? 'run-5',
        at: 1001,
        state: 'unknown'
      }
    ],
    gaps: ['阶段 2 日志未保留完整工具回执', '阶段 3 部分快照按索引补建'],
    ...patch
  }
}

let selectedTaskIds = []
let refreshCount = 0
const baseProps = () => ({
  taskId: 'task-1',
  onSelect: (id) => { selectedTaskIds.push(id) },
  onRefresh: () => { refreshCount += 1 }
})

try {
  // ---- 1. 缺能力隐藏 & 残缺接口隐藏 ----
  await render(baseProps())
  assert.equal(host.innerHTML, '', 'bridge.checkpoints 缺失时完全隐藏')
  assert.equal(calls.list.length, 0)

  window.agentdeck.checkpoints = { list: async () => ({ points: [], gaps: [] }) }
  await render(baseProps())
  assert.equal(host.innerHTML, '', 'bridge.checkpoints 方法残缺时隐藏')

  // ---- 2. 默认收起不加载，展开才加载 ----
  mockApi = {
    list: async (input) => {
      calls.list.push(input)
      return { points: samplePoints, gaps: ['阶段 2 日志未保留完整工具回执', '历史任务事件已按窗口截断'] }
    },
    preview: async (input) => {
      calls.preview.push(input)
      return makePreview(input.checkpointId)
    },
    apply: async (input) => {
      calls.apply.push(input)
      return { ok: true }
    }
  }
  window.agentdeck.checkpoints = mockApi

  await render(baseProps())
  const expandBtn = buttonByText('展开')
  assert.ok(expandBtn, '默认收起渲染标题栏与展开按钮')
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false')
  assert.equal(calls.list.length, 0, '收起态不得调用 list')
  assert.equal(calls.preview.length, 0, '收起态不得调用 preview')
  assertAllButtonsTyped('collapsed')

  await click(expandBtn, '展开面板')
  await settle()
  assert.equal(calls.list.length, 1, '展开后调用一次 list')
  assert.deepEqual(plain(calls.list[0]), { taskId: 'task-1' })
  assert.equal(calls.preview.length, 1, '展开后加载首个检查点预览')
  assert.deepEqual(plain(calls.preview[0]), { taskId: 'task-1', checkpointId: 'cp-turn-4' })
  assert.equal(buttonByText('收起').getAttribute('aria-expanded'), 'true')
  assertAllButtonsTyped('expanded')

  // ---- 3. 展示完整性：阶段会话、去重缺口、会话摘要、文件差异/冲突、外部动作与回执 ----
  assert.ok(text().includes('阶段 3 · 会话 5'), '显示阶段和会话序号')
  assert.ok(text().includes('上一条回复（第 4 回合前 · 调整加载提示）'), '显示会话摘要')
  assert.ok(text().includes('历史任务事件已按窗口截断'), '显示 list 缺口')
  assert.ok(text().includes('阶段 3 部分快照按索引补建'), '显示 preview 缺口')
  const gapItems = [...host.querySelectorAll('.checkpoints-gap-list li')].map((n) => n.textContent)
  assert.equal(gapItems.filter((g) => g === '阶段 2 日志未保留完整工具回执').length, 1, 'list 与 preview 相同缺口去重')

  const checkboxes = [...host.querySelectorAll('.checkpoints-files input[type="checkbox"]')]
  assert.equal(checkboxes.length, 2)
  assert.equal(checkboxes[0].checked, false, '可恢复文件默认不勾选')
  assert.equal(checkboxes[0].disabled, false, '可恢复文件允许勾选')
  assert.equal(checkboxes[1].checked, false, '冲突文件默认不勾选')
  assert.equal(checkboxes[1].disabled, true, '不可恢复文件禁用勾选')
  assert.ok(text().includes('后续有其他修改'), '显示冲突原因')
  assert.ok(text().includes('− 正在同步') && text().includes('+ 加载中'), '显示文件差异')
  // 点击 <summary> 查看差异不能误触 checkbox
  const diffSummary = host.querySelector('.checkpoints-diff summary')
  await click(diffSummary, '展开差异详情')
  assert.equal(checkboxes[0].checked, false, '点击查看差异不得误勾选文件')

  assert.ok(text().includes('外部操作 · 不撤销、不重放'), '单列强调外部操作不撤销、不重放')
  assert.ok(text().includes('通知发送') && text().includes('已确认') && text().includes('200 OK · msg-99'), '显示外部动作状态与回执')
  assert.ok(text().includes('远端发布') && text().includes('目标摘要 abcdef123456') && text().includes('结果未知') && text().includes('未收到确认回执'), '摘要格式与未知回执可见')

  // 确认初始文件为 0 时「恢复选中文件 (0)」禁用，分叉与恢复会话可用
  assert.equal(buttonByText('恢复选中文件 (0)').disabled, true)
  assert.equal(buttonByText('从检查点分叉').disabled, false)
  assert.equal(buttonByText('恢复会话').disabled, false)

  // ---- 4. 分类 Tab（含键盘方向键/Home/End）与下拉切换 ----
  const tabs = [...host.querySelectorAll('[role="tab"]')]
  assert.deepEqual(tabs.map((t) => t.textContent), ['回合', '阶段', '队员成果'])
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true')

  await act(async () => {
    tabs[0].focus()
    tabs[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await sleep(0)
  })
  await settle()
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'ArrowRight 切换到阶段')
  assert.ok(document.activeElement === tabs[1], 'ArrowRight 同步移动焦点')
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-stage-3', '切到阶段后加载阶段检查点预览')

  await act(async () => {
    tabs[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await sleep(0)
  })
  await settle()
  assert.equal(tabs[2].getAttribute('aria-selected'), 'true', 'End 切换到队员成果')
  assert.ok(document.activeElement === tabs[2], 'document.activeElement 应为 tabs[2]')
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-worker-7')

  await act(async () => {
    tabs[2].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    await sleep(0)
  })
  await settle()
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true', 'Home 回到回合')

  const select = host.querySelector('select[aria-label="选择检查点"]')
  await selectValue(select, 'cp-turn-2')
  await settle()
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-turn-2', '下拉选择触发对应检查点预览')

  // 收起期间在途 list 迟到不写回
  const slowExpandGate = deferred()
  window.agentdeck.checkpoints = { ...mockApi, list: () => slowExpandGate.promise }
  await click(buttonByText('收起'), '收起')
  await click(buttonByText('展开'), '重展开触发慢 list')
  await click(buttonByText('收起'), '立即收起')
  await act(async () => {
    slowExpandGate.resolve({ points: [{ ...samplePoints[0], label: 'COLLAPSED_LEAK' }], gaps: [] })
    await sleep(0)
  })
  await settle()
  assert.ok(!text().includes('COLLAPSED_LEAK'), '收起后迟到 list 不得写回')
  window.agentdeck.checkpoints = { ...mockApi }

  // ---- 5. openAt 自动展开、精确匹配、不默认恢复、失效提示与跨任务不泄漏 ----
  const applyCountBeforeOpenAt = calls.apply.length
  // 注意 sourceTaskId='task-1', throughSeq=40 同时存在于 turn 和 stage；精确匹配应优先命中 turn
  await render({ ...baseProps(), openAt: { sourceTaskId: 'task-1', throughSeq: 40, nonce: 1 } })
  assert.equal(buttonByText('收起').getAttribute('aria-expanded'), 'true', 'openAt 触发自动展开')
  assert.equal(host.querySelector('[role="tab"][aria-selected="true"]').textContent, '回合')
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-turn-4', '同序号优先精确匹配 turn')

  // worker 精确匹配
  await render({ ...baseProps(), openAt: { sourceTaskId: 'task-1', throughSeq: 55, nonce: 2 } })
  assert.equal(host.querySelector('[role="tab"][aria-selected="true"]').textContent, '队员成果')
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-worker-7', 'openAt 精确匹配队员检查点')
  assert.equal(calls.apply.length, applyCountBeforeOpenAt, 'openAt 命中只预览，绝不默认恢复')
  assert.equal(host.querySelectorAll('.checkpoints-files input[type="checkbox"]:checked').length, 0, 'openAt 命中后文件仍全不选')

  // 精确匹配失败（相差 1，不得模糊命中 40）-> 提示失效且不预览/恢复无关检查点
  const previewsBeforeMiss = calls.preview.length
  await render({ ...baseProps(), openAt: { sourceTaskId: 'task-1', throughSeq: 41, nonce: 3 } })
  assert.ok(text().includes('未找到精确匹配的检查点') && text().includes('#41'), 'openAt 未精确命中显示失效提示')
  assert.equal(calls.preview.length, previewsBeforeMiss, 'openAt 未命中不得回退预览无关检查点')
  assert.equal(calls.apply.length, applyCountBeforeOpenAt, 'openAt 未命中不得默认恢复')
  assert.equal(buttonByText('恢复会话'), undefined, 'openAt 未命中时不展示可执行动作')
  assert.equal(buttonByText('从检查点分叉'), undefined)

  // 切到 task-2 但保留旧 openAt（nonce 未变）-> 不得把 task-1 的 openAt 泄漏给 task-2
  const listsBeforeSwitch = calls.list.length
  await render({ ...baseProps(), taskId: 'task-2', openAt: { sourceTaskId: 'task-1', throughSeq: 41, nonce: 3 } })
  assert.equal(buttonByText('展开')?.getAttribute('aria-expanded'), 'false', '切任务时旧 openAt 不自动展开')
  assert.equal(calls.list.length, listsBeforeSwitch, '切任务保持收起不请求 list')

  // 带新 nonce 的 openAt 在 task-2 触发
  await render({ ...baseProps(), taskId: 'task-2', openAt: { sourceTaskId: 'task-0', throughSeq: 18, nonce: 4 } })
  assert.equal(calls.list.at(-1).taskId, 'task-2')
  assert.equal(calls.preview.at(-1).checkpointId, 'cp-turn-2')

  // 切回 task-1 带着旧 openAt 也不得复燃
  await render({ ...baseProps(), taskId: 'task-1', openAt: { sourceTaskId: 'task-0', throughSeq: 18, nonce: 4 } })
  assert.equal(buttonByText('展开')?.getAttribute('aria-expanded'), 'false', '切回旧任务不重放已消费的 openAt')

  // ---- 6. 按 blocked 独立禁用 + 确认前不 apply + 防重复提交 + 三种独立动作 ----
  let previewPatch = { sessionBlocked: '任务运行中，请先停止', codeBlocked: undefined, forkBlocked: undefined }
  window.agentdeck.checkpoints = {
    ...mockApi,
    preview: async (input) => {
      calls.preview.push(input)
      return makePreview(input.checkpointId, previewPatch)
    }
  }
  await click(buttonByText('展开'), '展开验证 blocked')
  await settle()
  assert.equal(buttonByText('恢复会话').disabled, true, 'sessionBlocked 禁用恢复会话')
  assert.ok(text().includes('任务运行中，请先停止'), '展示 sessionBlocked 原因')
  assert.equal(buttonByText('从检查点分叉').disabled, false, 'sessionBlocked 不影响分叉')

  // 切为 codeBlocked
  previewPatch = { sessionBlocked: undefined, codeBlocked: '工作区存在未处理冲突', forkBlocked: undefined }
  await click(buttonByText('刷新'), '刷新看 codeBlocked')
  await settle()
  assert.ok(text().includes('工作区存在未处理冲突'), '展示 codeBlocked 原因')
  assert.equal(host.querySelector('.checkpoints-files input[type="checkbox"]').disabled, true, 'codeBlocked 禁用文件勾选')
  assert.equal(buttonByText('恢复选中文件 (0)').disabled, true)
  assert.equal(buttonByText('恢复会话').disabled, false, 'codeBlocked 不影响恢复会话')
  assert.equal(buttonByText('从检查点分叉').disabled, false, 'codeBlocked 不影响分叉')

  // 切为 forkBlocked
  previewPatch = { sessionBlocked: undefined, codeBlocked: undefined, forkBlocked: '当前快照不可分叉' }
  await click(buttonByText('刷新'), '刷新看 forkBlocked')
  await settle()
  assert.ok(text().includes('当前快照不可分叉'), '展示 forkBlocked 原因')
  assert.equal(buttonByText('从检查点分叉').disabled, true, 'forkBlocked 禁用分叉')
  assert.equal(buttonByText('恢复会话').disabled, false, 'forkBlocked 不影响恢复会话')

  // 恢复可操作状态，验证三种动作均需先确认
  previewPatch = {}
  let currentRev = 1
  let applyResolver = null
  window.agentdeck.checkpoints = {
    list: async (input) => { calls.list.push(input); return { points: samplePoints, gaps: [] } },
    preview: async (input) => {
      calls.preview.push(input)
      return makePreview(input.checkpointId, { revision: `rev-${input.checkpointId}-${currentRev}` })
    },
    apply: async (input) => {
      calls.apply.push(input)
      if (applyResolver) return applyResolver(input)
      return { ok: true }
    }
  }
  await click(buttonByText('刷新'), '刷新恢复正常预览')
  await settle()

  // 6a. 分叉：先弹确认（不直接 apply），Escape 取消也不 apply；确认后传 mode:'fork'、刷新并 onSelect 新 taskId
  const applyBeforeFork = calls.apply.length
  await click(buttonByText('从检查点分叉'), '点从检查点分叉')
  assert.equal(calls.apply.length, applyBeforeFork, '未确认前不得调用 apply')
  assert.ok(text().includes('独立停放 Issue') && text().includes('不改源文件') && text().includes('不自动执行'))
  await act(async () => {
    host.querySelector('.checkpoints-panel').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(0)
  })
  assert.ok(host.querySelector('.checkpoints-confirm') === null, 'Escape 关闭确认')
  assert.equal(calls.apply.length, applyBeforeFork, 'Escape 取消不得调用 apply')

  await click(buttonByText('从检查点分叉'), '再次点从检查点分叉')
  const forkGate = deferred()
  applyResolver = () => forkGate.promise
  const confirmForkBtn = buttonByText('确认分叉')
  // 同帧双点防重复提交
  await act(async () => {
    confirmForkBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    confirmForkBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(0)
  })
  assert.equal(calls.apply.length, applyBeforeFork + 1, '防重复提交：同帧双点只触发一次 apply')
  assert.deepEqual(plain(calls.apply.at(-1)), {
    taskId: 'task-1',
    checkpointId: 'cp-turn-4',
    revision: 'rev-cp-turn-4-1',
    mode: 'fork'
  })
  assert.equal(buttonByText('正在执行…').disabled, true, '提交中确认按钮禁用')
  await act(async () => {
    forkGate.resolve({ ok: true, taskId: 'forked-issue-task-9' })
    await sleep(0)
  })
  await settle()
  assert.equal(refreshCount, 1, '分叉成功调用 onRefresh')
  assert.deepEqual(selectedTaskIds, ['forked-issue-task-9'], '分叉返回新 taskId 时调用 onSelect')

  // 6b. 恢复会话：只沿用对话和最新约束、不改代码、不自动执行
  applyResolver = async () => ({ ok: true, taskId: 'task-1' }) // 同 taskId 不重复跳转 onSelect
  await click(buttonByText('恢复会话'), '点恢复会话')
  assert.ok(text().includes('只在当前 Issue') && text().includes('不改代码') && text().includes('不自动执行'))
  await click(buttonByText('确认恢复会话'), '确认恢复会话')
  await settle()
  assert.deepEqual(plain(calls.apply.at(-1)), {
    taskId: 'task-1',
    checkpointId: 'cp-turn-4',
    revision: 'rev-cp-turn-4-1',
    mode: 'session'
  })
  assert.equal(refreshCount, 2, '恢复会话成功调用 onRefresh')
  assert.deepEqual(selectedTaskIds, ['forked-issue-task-9'], '同 taskId 不重复触发 onSelect')

  // 6c. 恢复选中文件：默认全不选，仅可恢复可选；确认后仅提交勾选 fileId，完成后清空勾选并更新 revision
  const fileCheckboxes = [...host.querySelectorAll('.checkpoints-files input[type="checkbox"]')]
  assert.equal(fileCheckboxes[0].checked, false)
  assert.equal(fileCheckboxes[1].disabled, true)
  await toggleCheckbox(fileCheckboxes[0], '勾选 src/view.tsx')
  assert.ok(buttonByText('恢复选中文件 (1)') && !buttonByText('恢复选中文件 (1)').disabled)

  currentRev = 2
  applyResolver = async () => ({ ok: true, restored: ['src/view.tsx'] })
  await click(buttonByText('恢复选中文件 (1)'), '点恢复选中文件')
  assert.ok(host.querySelector('.checkpoints-confirm').textContent.includes('src/view.tsx'))
  await click(buttonByText('确认恢复文件 (1)'), '确认恢复文件')
  await settle()
  assert.deepEqual(plain(calls.apply.at(-1)), {
    taskId: 'task-1',
    checkpointId: 'cp-turn-4',
    revision: 'rev-cp-turn-4-1',
    mode: 'code',
    fileIds: ['file-view']
  })
  assert.equal(refreshCount, 3, '恢复文件成功调用 onRefresh')
  assert.equal(host.querySelectorAll('.checkpoints-files input[type="checkbox"]:checked').length, 0, '成功后重置文件勾选')
  assert.ok(text().includes('rev-cp-turn-4-2'), '成功后自动刷新到新 revision')

  // ---- 7. 过期处理（revision 过期错误 + 手动刷新重取新版；刷新时检查点消失）----
  const refreshBeforeErr = refreshCount
  const selectBeforeErr = selectedTaskIds.length
  await toggleCheckbox(host.querySelector('.checkpoints-files input[type="checkbox"]'), '再次勾选文件')
  applyResolver = async () => ({ ok: false, error: '检查点已过期，请刷新后重试' })
  await click(buttonByText('恢复选中文件 (1)'), '点恢复文件（将过期）')
  await click(buttonByText('确认恢复文件 (1)'), '提交过期 revision')
  await settle()
  assert.ok(text().includes('检查点已过期，请刷新后重试'), '展示过期错误')
  assert.equal(refreshCount, refreshBeforeErr, 'apply 失败不得触发 onRefresh')
  assert.equal(selectedTaskIds.length, selectBeforeErr, 'apply 失败不得触发 onSelect')

  currentRev = 3
  await click(buttonByText('刷新检查点'), '点错误横幅中的刷新检查点')
  await settle()
  assert.ok(text().includes('rev-cp-turn-4-3'), '刷新后取得新 revision')

  // apply 抛异常与 list/preview 失败重试
  await toggleCheckbox(host.querySelector('.checkpoints-files input[type="checkbox"]'), '勾选文件验证 reject')
  applyResolver = async () => { throw new Error('网络异常：操作未提交') }
  await click(buttonByText('恢复选中文件 (1)'), '点恢复文件（将 reject）')
  await click(buttonByText('确认恢复文件 (1)'), '提交 reject')
  await settle()
  assert.ok(text().includes('网络异常：操作未提交'), 'apply 抛错展示可读提示')
  assert.equal(refreshCount, refreshBeforeErr, 'apply 抛错不得触发 onRefresh')

  let failPreviewOnce = true
  window.agentdeck.checkpoints = {
    ...mockApi,
    preview: async (input) => {
      calls.preview.push(input)
      if (failPreviewOnce) { failPreviewOnce = false; throw new Error('预览通道超时') }
      return makePreview(input.checkpointId, { revision: `rev-${input.checkpointId}-${currentRev}` })
    }
  }
  await click(buttonByText('刷新检查点'), '刷新触发 preview 失败')
  await settle()
  assert.ok(text().includes('预览通道超时'), '展示 preview 失败错误')
  await click(buttonByText('重试'), '重试 preview')
  await settle()
  assert.ok(text().includes('rev-cp-turn-4-3'), '重试 preview 成功恢复')

  let failListOnce = true
  window.agentdeck.checkpoints = {
    ...mockApi,
    list: async (input) => {
      calls.list.push(input)
      if (failListOnce) { failListOnce = false; throw new Error('列表读取失败') }
      return { points: samplePoints, gaps: [] }
    }
  }
  await click(buttonByText('刷新'), '触发 list 失败')
  await settle()
  assert.ok(text().includes('列表读取失败'), '展示 list 失败错误')
  await click(buttonByText('重试'), '重试 list')
  await settle()
  assert.ok(text().includes('阶段 3 · 会话 5'), '重试 list 成功恢复')

  // 空分类切换与无检查点空态
  window.agentdeck.checkpoints = {
    ...mockApi,
    list: async (input) => { calls.list.push(input); return { points: samplePoints.filter((p) => p.kind === 'turn'), gaps: [] } }
  }
  await click(buttonByText('刷新'), '加载仅含回合的列表')
  await settle()
  await click(buttonByText('队员成果'), '切到空队员分类')
  await settle()
  assert.ok(text().includes('当前分类暂无检查点'), '空分类明确提示')
  assert.equal(host.querySelector('select[aria-label="选择检查点"]').disabled, true)
  await click(buttonByText('回合'), '切回回合分类')
  await settle()

  // 刷新时当前检查点消失提示
  window.agentdeck.checkpoints = {
    ...mockApi,
    list: async (input) => {
      calls.list.push(input)
      return { points: samplePoints.filter((p) => p.id !== 'cp-turn-4'), gaps: [] }
    },
    preview: async (input) => {
      calls.preview.push(input)
      return makePreview(input.checkpointId, { revision: `rev-${input.checkpointId}-${currentRev}` })
    },
    apply: async (input) => {
      calls.apply.push(input)
      if (applyResolver) return applyResolver(input)
      return { ok: true }
    }
  }
  await click(buttonByText('刷新'), '刷新触发当前检查点消失')
  await settle()
  assert.ok(text().includes('此前查看的检查点已失效或被移除'), '刷新后检查点消失提示失效')
  assert.equal(buttonByText('恢复会话'), undefined, '失效未重选时不展示操作按钮')

  // ---- 8. 切换选项预览竞态 / 刷新竞态 / 切任务竞态 / 卸载竞态 ----
  window.agentdeck.checkpoints = { ...mockApi }
  await click(buttonByText('刷新'), '恢复完整列表')
  await settle()

  const slowPreview = deferred()
  const fastPreview = deferred()
  window.agentdeck.checkpoints = {
    ...mockApi,
    preview: async (input) => {
      calls.preview.push(input)
      if (input.checkpointId === 'cp-turn-2') return slowPreview.promise
      return fastPreview.promise
    }
  }
  await selectValue(host.querySelector('select[aria-label="选择检查点"]'), 'cp-turn-2')
  await selectValue(host.querySelector('select[aria-label="选择检查点"]'), 'cp-turn-4')
  await act(async () => {
    fastPreview.resolve(makePreview('cp-turn-4', { conversation: 'FAST_PREVIEW_WINS' }))
    await sleep(0)
  })
  await act(async () => {
    slowPreview.resolve(makePreview('cp-turn-2', { conversation: 'LATE_OPTION_SHOULD_DROP' }))
    await sleep(0)
  })
  await settle()
  assert.ok(text().includes('FAST_PREVIEW_WINS'), '选项切换：后选快速响应保留')
  assert.ok(!text().includes('LATE_OPTION_SHOULD_DROP'), '选项切换：先选慢响应迟到不得覆盖')

  // 刷新竞态
  const slowList = deferred()
  const fastList = deferred()
  let listIdx = 0
  window.agentdeck.checkpoints = {
    ...mockApi,
    list: async (input) => {
      calls.list.push(input)
      return ++listIdx === 1 ? slowList.promise : fastList.promise
    }
  }
  await click(buttonByText('刷新'), '触发慢刷新')
  await click(buttonByText('刷新'), '触发快刷新')
  await act(async () => {
    fastList.resolve({ points: samplePoints, gaps: [] })
    await sleep(0)
  })
  await act(async () => {
    slowList.resolve({ points: [{ ...samplePoints[0], label: 'LATE_REFRESH_SHOULD_DROP' }], gaps: [] })
    await sleep(0)
  })
  await settle()
  assert.ok(!text().includes('LATE_REFRESH_SHOULD_DROP'), '刷新竞态：慢刷新迟到不得覆盖新列表')

  // 切任务时在途 apply 迟到不得触发 onRefresh / onSelect
  const taskSwitchApplyGate = deferred()
  window.agentdeck.checkpoints = {
    ...mockApi,
    apply: async (input) => {
      calls.apply.push(input)
      return taskSwitchApplyGate.promise
    }
  }
  await click(buttonByText('从检查点分叉'), '准备在途分叉')
  await click(buttonByText('确认分叉'), '发起在途分叉')
  const refreshBeforeTaskSwitch = refreshCount
  const selectBeforeTaskSwitch = selectedTaskIds.length
  await render({ ...baseProps(), taskId: 'task-3' })
  await act(async () => {
    taskSwitchApplyGate.resolve({ ok: true, taskId: 'hijack-task-999' })
    await sleep(0)
  })
  await settle()
  assert.equal(refreshCount, refreshBeforeTaskSwitch, '切任务后旧任务在途 apply 不得回调 onRefresh')
  assert.equal(selectedTaskIds.length, selectBeforeTaskSwitch, '切任务后旧任务在途 apply 不得 hijack onSelect')
  assert.equal(buttonByText('展开')?.getAttribute('aria-expanded'), 'false', '新任务保持收起')

  // 卸载后在途 list 迟到不报错不写回
  const unmountListGate = deferred()
  window.agentdeck.checkpoints = { ...mockApi, list: () => unmountListGate.promise }
  await click(buttonByText('展开'), '展开后立即卸载')
  await unmount()
  await act(async () => {
    unmountListGate.resolve({ points: samplePoints, gaps: [] })
    await sleep(0)
  })
  assert.equal(host.innerHTML, '', '卸载后迟到结果不得重新写入 DOM')

  // ---- 9. 窄宽 (390 / 720) 与超长内容 & CSS 令牌/前缀静态审计 ----
  window.agentdeck.checkpoints = {
    list: async () => ({
      points: [{
        id: 'cp-long', kind: 'turn',
        label: '超长检查点名称_SuperLongCheckpointTitleWithoutSpaces_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        sourceTaskId: 'task_very_long_source_identifier_1234567890',
        stageTaskId: 'stage_very_long_identifier_0987654321',
        stage: 8, sessionIndex: 12, throughSeq: 999
      }],
      gaps: ['长缺口提示_ContinuousLongGapIdentifierWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ']
    }),
    preview: async (input) => ({
      point: {
        id: input.checkpointId, kind: 'turn',
        label: '超长检查点名称_SuperLongCheckpointTitleWithoutSpaces_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        sourceTaskId: 'task_very_long_source_identifier_1234567890',
        stageTaskId: 'stage_very_long_identifier_0987654321',
        stage: 8, sessionIndex: 12, throughSeq: 999
      },
      revision: 'rev-long-1',
      conversation: '超长会话摘要：https://example.invalid/very/long/unbroken/path/for/narrow/width/wrap/verification_0123456789',
      files: [{
        id: 'f-long',
        path: 'src/very/deep/nested/directory/structure/SuperLongComponentFilenameWithoutSpaces.tsx',
        restorable: true,
        reason: '长原因说明验证窄宽自动换行不撑破容器',
        diff: '− oldVeryLongLineWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ\n+ newVeryLongLineWithoutSpaces_0123456789'
      }],
      actions: [{
        id: 'a-long', kind: '外部通知',
        target: 'https://internal.example.invalid/webhook/very-long-target-endpoint',
        scope: '外部工作流', taskId: 'task-long', runId: 'run-long', at: 100,
        state: 'confirmed', receipt: 'receipt_very_long_identifier_without_spaces_0123456789'
      }],
      gaps: []
    }),
    apply: async () => ({ ok: true })
  }

  for (const width of [390, 720]) {
    host.style.width = `${width}px`
    await render({ ...baseProps(), taskId: `task-w-${width}` })
    await click(buttonByText('展开'), `${width}px 展开`)
    await settle()
    assert.ok(text().includes('SuperLongComponentFilenameWithoutSpaces.tsx'), `${width}px 窄宽渲染长路径`)
    assertAllButtonsTyped(`width-${width}`)
    await unmount()
  }

  const cssText = fs.readFileSync(path.join(root, 'src/renderer/src/components/task/checkpoints.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(cssText), false, 'checkpoints.css 严禁硬编码颜色')
  assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(cssText), false, 'checkpoints.css 严禁裸 px 字号')
  assert.ok(cssText.includes('@container (max-width: 440px)'), 'CSS 含窄容器断点适配 390px 宽')
  assert.ok(cssText.includes('overflow-wrap: anywhere'), 'CSS 含长文本折行保护')
  for (const token of ['--bg-raised', '--bg-inset', '--text', '--text-dim', '--border', '--accent', '--accent-soft', '--status-done-fg', '--status-queued-fg', '--status-failed-fg']) {
    assert.ok(cssText.includes(`var(${token})`), `CSS 引用主题令牌 ${token} 以适配暗浅色主题`)
  }
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(?:container|media)[^{]*\{/g, '')
  const dialogBodyBlock = stripped.match(/\.checkpoints-dialog\s+\.checkpoints-body\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(dialogBodyBlock, 'CSS 须定义 .checkpoints-dialog .checkpoints-body 规则')
  assert.equal(/\bflex\s*:\s*[^;]*\s0(?:px|%)?\b|\bflex-basis\s*:\s*0(?:px|%)?\b/.test(dialogBodyBlock), false, '无固定高度的 .checkpoints-dialog .checkpoints-body 严禁 flex-basis: 0（会把弹窗正文压扁）')
  assert.ok(/\bmin-height\s*:\s*0\b/.test(dialogBodyBlock), '.checkpoints-dialog .checkpoints-body 须设 min-height: 0 以在触及 max-height 时正常内滚')
  for (const match of stripped.matchAll(/(^|\})\s*([^{}@]+)\{/g)) {
    const selectorList = match[2].trim()
    if (!selectorList) continue
    for (const sel of selectorList.split(',')) {
      assert.ok(sel.trim().startsWith('.checkpoints-'), `选择器 "${sel.trim()}" 必须以 .checkpoints- 局部前缀开头`)
    }
  }

  console.log(`smoke-ui-checkpoints: ${calls.list.length} list + ${calls.preview.length} preview + ${calls.apply.length} apply checks passed`)
} catch (error) {
  console.error('smoke-ui-checkpoints FAILED:', error?.message ?? error)
  if (error?.stack) console.error(error.stack)
  process.exitCode = 1
} finally {
  await unmount().catch(() => {})
}
