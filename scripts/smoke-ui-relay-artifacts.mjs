#!/usr/bin/env node
// 阶段成果面板（RelayArtifactsPanel，阶段 7）专项：真实组件 DOM + 受控模拟 RelayReviewApi。
// 覆盖：
//   1. 按钮全量 type="button"，仅渲染 section 正文（无主界面/主草稿/审批副作用，onSent/promote/ask=0）；
//   2. 加载 / 空态 / 出错 / 重试 / 取消后迟到结果不写回 / 刷新防覆盖竞态 / 切换 stageTaskId 与卸载后防迟到写回；
//   3. 按所选阶段（overview.taskId + stage.stageTaskId）加载、会话范围与需求版本汇总、缺口提示（gaps）；
//   4. 9 类成果（计划/决策/变更/交付/报告/差异/测试/截图/审核）原始定位（来源、需求版本、会话、序号、来源任务、需复核/未验证状态）；
//   5. 按计划版本、计划内容定位与「全部计划」、关键词定位、tablist 键盘左右/Home/End 切换、手动刷新；
//   6. 按需 detail：仅点击时请求，纯文本防原始 HTML/外链/命令注入，仅允许本地栅格 data URI（拦截 svg+xml/http/file/javascript），不直接打开 imagePath；detail 加载中取消不写回；
//   7. 批注：1..2000 字校验、仅点保存（或非输入法 Ctrl+Enter）才 annotate、防连点、随机 id 防重复、中文输入法组合期保护；
//   8. 版本与条目隔离：按 artifactId+version 隔离草稿与反馈，更新后保留旧版与已消失条目的反馈并提示重新定位，不自动套用/发送/批准；
//   9. 样式与窄宽适配：验证 relay-artifacts.css 仅用局部前缀、零硬编码颜色与裸 px 字号、支持 390/720 容器规则与长中英文渲染。
// 运行：node scripts/smoke-ui-relay-artifacts.mjs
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
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement',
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

const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    loader: 'tsx',
    contents: `
      import { createElement, act } from 'react'
      import { createRoot } from 'react-dom/client'
      import { RelayArtifactsPanel, isTrustedRasterDataUrl } from './src/renderer/src/components/task/RelayArtifactsPanel'
      window.harness = { createElement, act, createRoot, RelayArtifactsPanel, isTrustedRasterDataUrl }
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

const { createElement, act, createRoot, RelayArtifactsPanel, isTrustedRasterDataUrl } = window.harness

const host = document.getElementById('app')
let appRoot = createRoot(host)

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 4) => act(async () => {
  for (let i = 0; i < rounds; i++) await sleep(0)
})
const render = async (props) => {
  await act(async () => {
    appRoot.render(createElement(RelayArtifactsPanel, props))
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
const typeTextarea = async (node, value) => {
  assert.ok(node, 'textarea 必须存在')
  await act(async () => {
    node.focus()
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(node, value)
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const typeSearch = async (node, value) => {
  assert.ok(node, 'search input 必须存在')
  await act(async () => {
    node.focus()
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value)
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const buttonByText = (text, scope = host) =>
  [...scope.querySelectorAll('button')].find((btn) => btn.textContent?.includes(text))

const plain = (value) => JSON.parse(JSON.stringify(value))
const assertAllButtonsTyped = (label) => {
  const buttons = [...host.querySelectorAll('button')]
  for (const btn of buttons) {
    assert.equal(btn.getAttribute('type'), 'button', `${label}: 按钮 "${btn.textContent?.trim()}" 必须显式设置 type="button"`)
  }
}

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const overviewBase = {
  taskId: 'task-root-1',
  stages: [
    { stageTaskId: 'stage-3', stage: 3, title: '导出服务', sessions: [3, 4, 5] },
    { stageTaskId: 'stage-2', stage: 2, title: '基础模型', sessions: [2] }
  ],
  currentStageTaskId: 'stage-3',
  workspace: 'D:/workspace/demo',
  models: [],
  outbound: false,
  policyRevision: 'pol-1'
}

const stage3 = overviewBase.stages[0]
const stage2 = overviewBase.stages[1]

const makeFullArtifactsList = () => ({
  items: [
    {
      artifactId: 'plan-v2', version: 'pv2', kind: 'plan', title: '校验 CSV',
      summary: '支持 UTF-8 BOM 与只读工作区导出校验',
      sourceTaskId: 'task-leader-3', sessionIndex: 5, runId: 'run-5', seq: 110,
      planVersion: 2, requirementVersion: 4, provenance: '领队计划', review: 'current'
    },
    {
      artifactId: 'plan-v1', version: 'pv1', kind: 'plan', title: '基础导出方案',
      summary: '完成基础导出接口',
      sourceTaskId: 'task-leader-3', sessionIndex: 3, runId: 'run-3', seq: 20,
      planVersion: 1, requirementVersion: 3, provenance: '领队计划', review: 'current'
    },
    {
      artifactId: 'test-1', version: '7d90af2', kind: 'test', title: '导出权限回归', outcome: 'failed',
      summary: '3 项通过，1 项待核实',
      sourceTaskId: 'task-worker-5', sessionIndex: 5, runId: 'run-5', seq: 127,
      planVersion: 2, requirementVersion: 4, provenance: '工具记录', review: 'recheck'
    },
    {
      artifactId: 'report-1', version: 'rep1', kind: 'report', title: '导出接口交付',
      summary: '新增 CSV 流式下载路由',
      sourceTaskId: 'task-worker-4', sessionIndex: 4, runId: 'run-4', seq: 88,
      planVersion: 2, requirementVersion: 4, provenance: '队员', review: 'scope_unknown'
    },
    {
      artifactId: 'diff-1', version: 'diff1', kind: 'diff', title: 'export.ts',
      summary: '+12 −3',
      sourceTaskId: 'task-worker-4', sessionIndex: 4, seq: 89,
      planVersion: 2, requirementVersion: 4, provenance: 'Git 工作区'
    },
    {
      artifactId: 'shot-1', version: 'shot1', kind: 'screenshot', title: 'export-dialog.png',
      summary: '导出弹窗截图',
      sourceTaskId: 'task-worker-5', sessionIndex: 5, seq: 129,
      planVersion: 2, requirementVersion: 4, provenance: '界面检查',
      imagePath: 'C:\\secret\\unsafe\\export-dialog.png',
      review: 'current'
    },
    {
      artifactId: 'dec-1', version: 'dec1', kind: 'decision', title: '采用流式写出',
      summary: '避免大文件内存溢出',
      sourceTaskId: 'task-leader-3', sessionIndex: 3, seq: 35,
      planVersion: 2, requirementVersion: 4, provenance: '用户答复', review: 'current'
    },
    {
      artifactId: 'chg-1', version: 'chg1', kind: 'change', title: '需求修订：增加只读模式',
      summary: '只读工作区允许导出但禁止落盘写入',
      sourceTaskId: 'task-root-1', sessionIndex: 4, seq: 70,
      planVersion: 2, requirementVersion: 4, provenance: '用户修订', review: 'recheck'
    },
    {
      artifactId: 'del-1', version: 'del1', kind: 'delivery', title: '子单 worker-4 交付分支',
      summary: '分支 agentdeck/w4 已审核',
      sourceTaskId: 'task-worker-4', sessionIndex: 4, seq: 95,
      planVersion: 2, requirementVersion: 4, provenance: '交付台账', review: 'current'
    },
    {
      artifactId: 'rev-1', version: 'rev1', kind: 'review', title: '领队阶段验收记录',
      summary: '主路径通过，权限边界待补测',
      sourceTaskId: 'task-leader-3', sessionIndex: 5, seq: 130,
      planVersion: 2, requirementVersion: 4, provenance: '领队验收', review: 'recheck'
    },
    {
      artifactId: 'rep-v1', version: 'rv1', kind: 'report', title: '第一版导出草稿',
      summary: '初始单表导出实现',
      sourceTaskId: 'task-worker-3', sessionIndex: 3, seq: 25,
      planVersion: 1, requirementVersion: 3, provenance: '队员', review: 'current'
    }
  ],
  notes: [
    {
      id: 'note-old-preset',
      taskId: 'task-root-1',
      stageTaskId: 'stage-3',
      artifactId: 'test-1',
      version: '9c2c102',
      title: '导出权限回归',
      text: '补一个只读工作区用例。',
      at: Date.now() - 60_000,
      stale: true
    }
  ],
  gaps: ['会话 4 缺少只读权限工具回执']
})

try {
  // ---- 1. 纯安全校验函数：仅允许本地栅格 base64 data URI ----
  assert.equal(isTrustedRasterDataUrl('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(isTrustedRasterDataUrl('data:image/jpeg;base64,/9j/4AAQ'), true)
  assert.equal(isTrustedRasterDataUrl('data:image/webp;base64,UklGRg=='), true)
  assert.equal(isTrustedRasterDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false, '禁止 svg+xml data URI')
  assert.equal(isTrustedRasterDataUrl('data:text/html;base64,PHNjcmlwdD4='), false, '禁止 text/html data URI')
  assert.equal(isTrustedRasterDataUrl('https://evil.example/shot.png'), false, '禁止外链图片')
  assert.equal(isTrustedRasterDataUrl('file:///C:/shot.png'), false, '禁止 file URI')
  assert.equal(isTrustedRasterDataUrl('javascript:alert(1)'), false, '禁止 javascript URI')
  assert.equal(isTrustedRasterDataUrl('C:\\secret\\shot.png'), false, '禁止本地文件路径')

  // ---- 2. 加载、取消后迟到结果不可写回、出错、重试、空态 ----
  let onOverviewCalls = 0
  let onSentCalls = 0
  let sideEffectCalls = 0
  const artifactsCalls = []
  const detailCalls = []
  const annotateCalls = []

  const slowInitial = deferred()
  let mode = 'slow-initial'
  const api = {
    overview: async () => { sideEffectCalls++; return { ok: true, value: overviewBase } },
    policy: async () => { sideEffectCalls++; return { ok: true, value: overviewBase } },
    preview: async () => { sideEffectCalls++; return { ok: false, error: 'forbidden' } },
    ask: async () => { sideEffectCalls++; return { ok: false, error: 'forbidden' } },
    close: async () => { sideEffectCalls++; return { ok: true } },
    promote: async () => { sideEffectCalls++; return { ok: false, error: 'forbidden' } },
    artifacts: async (input) => {
      artifactsCalls.push(input)
      if (mode === 'slow-initial') return slowInitial.promise
      if (mode === 'throw') throw new Error('网络中断')
      if (mode === 'fail') return { ok: false, error: '索引读取失败' }
      if (mode === 'empty') return { ok: true, value: { items: [], notes: [], gaps: [] } }
      return { ok: true, value: makeFullArtifactsList() }
    },
    detail: async (ref) => {
      detailCalls.push(ref)
      return { ok: true, value: { text: 'OK' } }
    },
    annotate: async (input) => {
      annotateCalls.push(input)
      return {
        ok: true,
        value: {
          id: input.id,
          taskId: input.taskId,
          stageTaskId: input.stageTaskId,
          artifactId: input.artifactId,
          version: input.version,
          title: 'mock',
          text: input.text,
          at: Date.now(),
          stale: false
        }
      }
    }
  }

  const baseProps = {
    api,
    overview: overviewBase,
    stage: stage3,
    onOverview: () => { onOverviewCalls++ },
    onSent: () => { onSentCalls++ }
  }

  // 2a. 加载中点击「取消」，随后迟到结果不得写回 DOM
  await render(baseProps)
  assert.ok(host.textContent.includes('正在加载第 3 阶段成果'), '初始呈现加载态')
  assertAllButtonsTyped('loading')
  await click(buttonByText('取消'), '取消初始加载')
  assert.ok(host.textContent.includes('已取消加载阶段成果'), '显示已取消提示')
  await act(async () => {
    slowInitial.resolve({ ok: true, value: makeFullArtifactsList() })
    await sleep(0)
  })
  await settle()
  assert.ok(!host.textContent.includes('导出权限回归'), '取消后迟到的 artifacts 响应不可写回')

  // 2b. 出错（reject 异常与 ok:false）及重试
  mode = 'throw'
  await click(buttonByText('重试'), '从取消重试进入异常错误态')
  assert.ok(host.textContent.includes('加载阶段成果失败：网络中断'), '渲染 Promise 异常错误')
  mode = 'fail'
  await click(buttonByText('重试'), '从异常重试进入返回值错误态')
  assert.ok(host.textContent.includes('加载阶段成果失败：索引读取失败'), '渲染加载错误')
  assertAllButtonsTyped('error')

  // 2c. 重试进入空态，再刷新进入完整数据
  mode = 'empty'
  await click(buttonByText('重试'), '错误态重试进入空态')
  assert.ok(host.textContent.includes('当前阶段暂无成果记录'), '空态渲染')
  assertAllButtonsTyped('empty')

  mode = 'full'
  await click(buttonByText('刷新'), '空态刷新')
  assertAllButtonsTyped('full')
  assert.deepEqual(plain(artifactsCalls.at(-1)), { taskId: 'task-root-1', stageTaskId: 'stage-3' }, '按 overview.taskId + stage.stageTaskId 加载')

  // ---- 3. 元信息、缺口、9 类成果、原始定位、状态区分、计划筛选与键盘切换 ----
  const text = () => host.textContent || ''
  assert.ok(text().includes('会话 3 – 5 · 需求 v4') || text().includes('会话 3 – 5 · 需求 v3 – v4'), '展示会话范围与需求版本')
  assert.ok(text().includes('信息缺口提示（1）') && text().includes('会话 4 缺少只读权限工具回执'), '展示缺口提示')
  assert.ok(text().includes('计划 v2 · 校验 CSV'), '计划 tab 展示版本号与计划标题')
  assert.ok(text().includes('支持 UTF-8 BOM 与只读工作区导出校验'), '展示计划内容摘要')

  // 检查 9 类成果在全部计划下全部可呈现
  await click(buttonByText('全部计划'), '切换全部计划')
  for (const kindLabel of ['计划', '决策', '变更', '交付', '报告', '差异', '测试', '截图', '审核']) {
    const badge = [...host.querySelectorAll('.relay-artifacts-kind')].find((n) => n.textContent === kindLabel)
    assert.ok(badge, `全部计划下存在类型徽章：${kindLabel}`)
  }
  assert.ok(text().includes('第一版导出草稿'), '全部计划展示计划 v1 成果')
  assert.ok(text().includes('工具记录') && text().includes('#127') && text().includes('task-worker-5'), '测试卡片呈现来源/序号/来源任务')
  assert.ok(text().includes('需复核'), '区分需复核状态')
  assert.ok(text().includes('未验证 · 范围待核实'), '区分 scope_unknown 未验证状态')
  assert.ok([...host.querySelectorAll('.relay-artifacts-badge')].some((n) => n.textContent === '未验证'), '区分缺失 review 的未验证状态')
  assert.ok(text().includes('对应当前要求'), '区分当前与待复核状态')
  assert.ok(text().includes('验证失败') && !text().includes('已核验'), '失败的验证不能被标记为通过')

  // 键盘 tablist 导航（ArrowRight / Home / End）
  const tabs = [...host.querySelectorAll('[role="tab"]')]
  assert.equal(tabs.length, 3)
  await act(async () => {
    tabs[2].focus()
    tabs[2].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
  })
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true', 'Home 键切回首个计划标签')
  assert.ok(!text().includes('第一版导出草稿'), '计划 v2 下不混入仅属 v1 的成果')
  await act(async () => {
    tabs[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'ArrowRight 切换到计划 v1')
  assert.ok(text().includes('第一版导出草稿'), '计划 v1 展示对应成果')
  await act(async () => {
    tabs[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
  })

  // 按计划内容关键词定位成果
  const searchInput = host.querySelector('.relay-artifacts-search')
  await typeSearch(searchInput, 'UTF-8 BOM')
  assert.ok(text().includes('导出权限回归'), '用计划 v2 计划内容关键词可定位属下成果')
  await click(buttonByText('清空'), '清空筛选')

  // ---- 4. 按需 detail、安全隔离（HTML/外链/imagePath/svg+xml）、detail 取消与重试 ----
  assert.equal(detailCalls.length, 0, '未展开详情前不得预拉取 detail')

  // 4a. 截图卡片：imagePath 绝不直接放进 img/a，只展示为纯文本
  const shotCard = host.querySelector('[data-artifact-id="shot-1"]')
  assert.ok(shotCard.textContent.includes('C:\\secret\\unsafe\\export-dialog.png'), '以纯文本展示 imagePath')
  assert.equal(shotCard.querySelector('img'), null, '未拉取 detail 前不渲染 img')
  assert.equal(shotCard.querySelector('a'), null, '绝不生成可点击外链')

  let detailStage = 'untrusted'
  const slowDetail = deferred()
  api.detail = async (ref) => {
    detailCalls.push(ref)
    if (detailStage === 'untrusted') {
      return {
        ok: true,
        value: {
          text: '<script>alert(1)</script><img src=x onerror=alert(2)><a href="https://evil.example">外链</a>\n$(rm -rf /)',
          imageDataUrl: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+'
        }
      }
    }
    if (detailStage === 'error') return { ok: false, error: '权限不足，无法读取截图' }
    if (detailStage === 'slow-cancel') return slowDetail.promise
    return {
      ok: true,
      value: {
        text: 'PNG 截图已解码',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        gap: '截图底部状态栏被系统缩放裁切'
      }
    }
  }

  // 不可信 imageDataUrl（svg+xml）与原始 HTML/外链注入测试
  await click(buttonByText('查看截图', shotCard), '查看截图（不可信响应）')
  assert.deepEqual(plain(detailCalls.at(-1)), {
    taskId: 'task-root-1', stageTaskId: 'stage-3', artifactId: 'shot-1', version: 'shot1'
  })
  assert.equal(shotCard.querySelector('img'), null, '不可信 svg+xml data URI 必须被拦截')
  assert.ok(shotCard.textContent.includes('已拦截不可信图片内容'), '提示已拦截不可信图片')
  assert.equal(host.querySelectorAll('script, iframe, a[href]').length, 0, 'detail 文本中的 HTML/外链绝不变成真实 DOM 标签')
  assert.ok(shotCard.querySelector('pre').textContent.includes('<script>alert(1)</script>'), '原始文本原样安全显示')

  // 4b. test 卡片按钮文案与查看原始证据 · #127
  const testEvidenceBtn = buttonByText('查看原始证据 · #127', host.querySelector('[data-artifact-id="test-1"]'))
  assert.ok(testEvidenceBtn, 'test 卡片按 seq 显示查看原始证据 · #127')
  await click(testEvidenceBtn, '展开 test 原始证据')
  assert.ok(buttonByText('收起原始证据', host.querySelector('[data-artifact-id="test-1"]')), '展开后显示收起原始证据')

  // 收起 shot-1 后改用 diff-1 测错误重试与取消迟到，再收起 shot-1 刷新后测可信 PNG data URI
  await click(buttonByText('收起截图', shotCard), '收起截图')
  const diffCard = host.querySelector('[data-artifact-id="diff-1"]')
  detailStage = 'error'
  await click(buttonByText('查看差异', diffCard), '触发 diff detail 失败')
  assert.ok(diffCard.textContent.includes('读取失败：权限不足，无法读取截图'))
  detailStage = 'slow-cancel'
  await click(buttonByText('重试', diffCard), '触发慢 detail 后取消')
  await click(buttonByText('取消', diffCard), '取消 loading 中的 detail')
  await act(async () => {
    slowDetail.resolve({ ok: true, value: { text: 'LATE_DETAIL_SHOULD_DROP' } })
    await sleep(0)
  })
  await settle()
  assert.ok(!diffCard.textContent.includes('LATE_DETAIL_SHOULD_DROP'), 'detail 取消后迟到结果不可写回')

  // 刷新后对已收起的 shot-1 按需重新读取可信本地栅格 PNG data URI
  await click(buttonByText('刷新'), '刷新以重新读取 shot-1 截图')
  detailStage = 'trusted'
  const shotCardAfterRefresh = host.querySelector('[data-artifact-id="shot-1"]')
  await click(buttonByText('查看截图', shotCardAfterRefresh), '加载可信 PNG data URI')
  const img = shotCardAfterRefresh.querySelector('img')
  assert.ok(img, '可信本地栅格 png data URI 渲染 img')
  assert.ok(img.getAttribute('src').startsWith('data:image/png;base64,'), 'img src 为本地栅格 data URI')
  assert.ok(shotCardAfterRefresh.textContent.includes('详情缺口：截图底部状态栏被系统缩放裁切'), '展示 detail.gap')

  // ---- 5. 批注：仅点保存才调、1..2000 校验、防连点、随机 id、中文输入法组合保护 ----
  const testCard = host.querySelector('[data-artifact-id="test-1"]')
  await click(buttonByText('批注', testCard), '展开测试卡片批注区')
  const testArea = () => testCard.querySelector('textarea')
  const saveBtn = () => buttonByText('保存批注', testCard)

  // 5a. 仅输入草稿不会调用 api.annotate
  await typeTextarea(testArea(), '   ')
  assert.equal(saveBtn().disabled, true, '纯空白批注禁止保存')
  assert.equal(annotateCalls.length, 0)

  // 5b. 超过 2000 字拦截
  await typeTextarea(testArea(), '字'.repeat(2001))
  assert.equal(saveBtn().disabled, true, '超过 2000 字禁用保存')
  assert.ok(testCard.textContent.includes('批注需在 1 至 2000 字之间（当前 2001 字）'))
  await act(async () => {
    testArea().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
  })
  assert.equal(annotateCalls.length, 0, '超限快捷键也不得触发 annotate')

  // 5c. 中文输入法组合期 Ctrl+Enter 不得触发保存
  await typeTextarea(testArea(), '中文')
  await act(async () => {
    testArea().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }))
    testArea().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, keyCode: 229, bubbles: true }))
  })
  assert.equal(annotateCalls.length, 0, 'IME 组合期不得触发 annotate')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(testArea(), '中文批注内容')
    testArea().dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '中文批注内容' }))
  })
  assert.equal(annotateCalls.length, 0, '输入法上屏仍不自动保存，需用户显式点击保存')

  // 5d. 连点防重复 + 失败保留草稿 + 随机 id 防重复
  let annotateMode = 'slow-fail'
  const slowAnnotate = deferred()
  api.annotate = async (input) => {
    annotateCalls.push(input)
    if (annotateMode === 'slow-fail') return slowAnnotate.promise
    return {
      ok: true,
      value: {
        id: input.id,
        taskId: input.taskId,
        stageTaskId: input.stageTaskId,
        artifactId: input.artifactId,
        version: input.version,
        title: '导出权限回归',
        text: input.text,
        at: Date.now(),
        stale: false
      }
    }
  }
  await act(async () => {
    saveBtn().click()
    saveBtn().click()
  })
  assert.equal(annotateCalls.length, 1, '在途连点仅发起一次 annotate')
  await act(async () => {
    slowAnnotate.resolve({ ok: false, error: '磁盘暂不可写' })
    await sleep(0)
  })
  await settle()
  assert.ok(testCard.textContent.includes('磁盘暂不可写'), '保存失败显示错误')
  assert.equal(testArea().value, '中文批注内容', '保存失败保留草稿')

  // 重试成功，再保存第二条（恰好 2000 字）校验随机 id 唯一
  annotateMode = 'ok'
  await click(saveBtn(), '重试保存批注')
  assert.equal(testArea().value, '', '保存成功后清空当前版本草稿')
  assert.ok(testCard.textContent.includes('中文批注内容'), '当前版本卡片立即呈现已保存批注')
  const firstId = annotateCalls.at(-1).id
  assert.equal(annotateCalls.at(-1).taskId, 'task-root-1')
  assert.equal(annotateCalls.at(-1).stageTaskId, 'stage-3')
  assert.equal(annotateCalls.at(-1).artifactId, 'test-1')
  assert.equal(annotateCalls.at(-1).version, '7d90af2')

  const exact2000 = '测'.repeat(2000)
  await typeTextarea(testArea(), exact2000)
  assert.equal(saveBtn().disabled, false, '恰好 2000 字允许保存')
  await click(saveBtn(), '保存 2000 字边界批注')
  const secondId = annotateCalls.at(-1).id
  assert.notEqual(firstId, secondId, '两次保存生成不同的随机 id')
  assert.equal(annotateCalls.at(-1).text.length, 2000)

  // 恰好 1 字可通过非输入法 Ctrl+Enter 触发保存
  await typeTextarea(testArea(), '好')
  await act(async () => {
    testArea().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    await sleep(0)
  })
  await settle()
  assert.equal(annotateCalls.at(-1).text, '好', '恰好 1 字与非 IME Ctrl+Enter 保存成功')

  // ---- 6. artifactId+version 草稿隔离 & 刷新更新后保留旧版和已消失条目的反馈 ----
  const reportCard = host.querySelector('[data-artifact-id="report-1"]')
  await click(buttonByText('批注', reportCard), '打开 report-1 批注')
  await typeTextarea(reportCard.querySelector('textarea'), 'report-1 旧版草稿')

  const delCard = host.querySelector('[data-artifact-id="del-1"]')
  await click(buttonByText('批注', delCard), '打开 del-1 批注')
  await typeTextarea(delCard.querySelector('textarea'), 'del-1 即将消失条目的反馈')
  await click(buttonByText('保存批注', delCard), '保存 del-1 批注')

  // 刷新：test-1 升级到版本 88ab111，del-1 从新列表消失（且服务端故意遗漏 del-1 批注，验证前端也保留），report-1 升级到 rep2
  const updatedList = makeFullArtifactsList()
  updatedList.items = updatedList.items
    .filter((item) => item.artifactId !== 'del-1')
    .map((item) => {
      if (item.artifactId === 'test-1') return { ...item, version: '88ab111', summary: '4 项全部通过', review: 'current' }
      if (item.artifactId === 'report-1') return { ...item, version: 'rep2', summary: '已更新路由文档' }
      return item
    })
  // 服务端只保留了 preset + 模拟刚存进来的 test-1 旧版批注（带 stale: true），故意不包含 del-1 批注
  updatedList.notes = [
    ...updatedList.notes,
    {
      id: firstId,
      taskId: 'task-root-1',
      stageTaskId: 'stage-3',
      artifactId: 'test-1',
      version: '7d90af2',
      title: '导出权限回归',
      text: '中文批注内容',
      at: Date.now(),
      stale: true
    }
  ]

  // 同时验证刷新竞态：先发一个慢刷新，再发一个快刷新，慢的不得覆盖快的
  const slowRefresh = deferred()
  let refreshAttempt = 0
  api.artifacts = async (input) => {
    artifactsCalls.push(input)
    refreshAttempt++
    if (refreshAttempt === 1) return slowRefresh.promise
    return { ok: true, value: updatedList }
  }
  await click(buttonByText('刷新'), '触发慢刷新')
  // 先取消并再刷新（快返回）
  await click(buttonByText('取消'), '取消慢刷新')
  await click(buttonByText('刷新'), '触发快刷新')
  await act(async () => {
    slowRefresh.resolve({
      ok: true,
      value: { items: [{ ...updatedList.items[0], title: 'STALE_REFRESH_SHOULD_IGNORE' }], notes: [], gaps: [] }
    })
    await sleep(0)
  })
  await settle()
  assert.ok(!text().includes('STALE_REFRESH_SHOULD_IGNORE'), '刷新竞态：迟到旧响应不得覆盖新成果')

  // 检验版本隔离与旧版/消失条目保留
  const testCardV2 = host.querySelector('[data-artifact-id="test-1"][data-artifact-version="88ab111"]')
  assert.ok(testCardV2, 'test-1 已更新至版本 88ab111')
  assert.ok(!testCardV2.textContent.includes('已本地保存'), '旧版批注不得冒充当前新版批注')
  const reportCardV2 = host.querySelector('[data-artifact-id="report-1"][data-artifact-version="rep2"]')
  assert.ok(reportCardV2, 'report-1 已更新至 rep2')
  assert.equal(reportCardV2.querySelector('textarea'), null, 'report-1 旧版未保存草稿不自动套用或展开新版')
  await click(buttonByText('批注', reportCardV2), '打开 report-1 新版批注检查草稿')
  assert.equal(reportCardV2.querySelector('textarea').value, '', 'report-1@rep2 草稿必须为空')

  const staleSection = host.querySelector('.relay-artifacts-stale-section')
  assert.ok(staleSection, '存在旧版批注区域')
  assert.ok(staleSection.textContent.includes('旧版批注 · 请重新定位'), '提示重新定位')
  assert.ok(staleSection.textContent.includes('中文批注内容'), '保留更新前 test-1 的反馈')
  assert.ok(staleSection.textContent.includes('del-1 即将消失条目的反馈') && staleSection.textContent.includes('原成果已消失'), '保留已消失条目 del-1 的反馈并标注已消失')

  // 点击「定位当前成果（版本 88ab111）」仅聚焦新卡片，不填充草稿、不发送、不批准
  const locateBtn = buttonByText('定位当前成果（版本 88ab111）', staleSection)
  await click(locateBtn, '从旧版批注定位当前成果')
  assert.equal(document.activeElement, testCardV2, '定位按钮将焦点移到新版卡片')
  assert.equal(testCardV2.querySelector('textarea'), null, '定位不自动填写或打开提交')

  // ---- 7. 切换 stageTaskId 与卸载后，迟到 artifacts/annotate 回调不可写回 ----
  const slowStage2 = deferred()
  const slowDetailStage3 = deferred()
  const slowAnnotateSwitch = deferred()
  api.artifacts = async (input) => {
    artifactsCalls.push(input)
    if (input.stageTaskId === 'stage-2') return slowStage2.promise
    return { ok: true, value: updatedList }
  }
  api.detail = async () => slowDetailStage3.promise
  api.annotate = async (input) => {
    annotateCalls.push(input)
    return slowAnnotateSwitch.promise
  }

  // 在 stage-3 发起一个挂起的 annotate，随即切到 stage-2 并解决旧 annotate，确认不会写回 stage-2
  const decCard = host.querySelector('[data-artifact-id="dec-1"]')
  await click(buttonByText('批注', decCard), '展开 dec-1 批注')
  await typeTextarea(decCard.querySelector('textarea'), '旧阶段在途批注')
  await click(buttonByText('保存批注', decCard), '发起在途 annotate')

  // 切到 stage-2（同时 stage-2 挂起），然后立刻解决旧 annotate，再切回 stage-3 并解决 stage-2
  await render({ ...baseProps, stage: stage2 })
  await act(async () => {
    slowAnnotateSwitch.resolve({
      ok: true,
      value: {
        id: 'late-note-stage3',
        taskId: 'task-root-1',
        stageTaskId: 'stage-3',
        artifactId: 'dec-1',
        version: 'dec1',
        title: '采用流式写出',
        text: 'LATE_ANNOTATE_SHOULD_DROP',
        at: Date.now(),
        stale: false
      }
    })
    await sleep(0)
  })
  assert.ok(!text().includes('LATE_ANNOTATE_SHOULD_DROP'), '切换阶段后旧 annotate 迟到结果不可写回')

  await render({ ...baseProps, stage: stage3 })
  await act(async () => {
    slowStage2.resolve({
      ok: true,
      value: {
        items: [{
          artifactId: 'leak-2', version: 'v2', kind: 'report', title: 'STAGE2_LEAK',
          summary: '不应泄漏', sourceTaskId: 's2', sessionIndex: 2, planVersion: 1, requirementVersion: 1, provenance: '队员'
        }],
        notes: [],
        gaps: []
      }
    })
    await sleep(0)
  })
  await settle()
  assert.ok(!text().includes('STAGE2_LEAK'), '切换 stageTaskId 后旧请求迟到不可写回')

  // 卸载后在途请求迟到不抛错、不写回
  const slowAfterUnmount = deferred()
  api.artifacts = async () => slowAfterUnmount.promise
  await render({ ...baseProps, overview: { ...overviewBase, taskId: 'task-root-2' } })
  await unmount()
  await act(async () => {
    slowAfterUnmount.resolve({ ok: true, value: makeFullArtifactsList() })
    await sleep(0)
  })
  assert.equal(host.innerHTML, '', '卸载后迟到结果不得重新写入 DOM')

  // ---- 8. 长中英文内容 & 390 / 720 宽度 & CSS 规范与令牌静态检查 ----
  const longItems = {
    items: [{
      artifactId: 'long-1', version: 'v_long_1', kind: 'report',
      title: '这是一个超长的阶段成果标题用于测试三百九十像素窄宽容器下的自动换行与不溢出表现_SuperLongUnbrokenIdentifierWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789',
      summary: '长中文说明与长英文混排：https://internal.example.invalid/very/long/path/without/spaces/for/wrapping/check 以及多段连续中文描述验证排版稳定且无横向撑破问题。',
      sourceTaskId: 'task_very_long_source_identifier_1234567890',
      sessionIndex: 12,
      runId: 'run_very_long_identifier_9876543210',
      seq: 9999,
      planVersion: 3,
      requirementVersion: 9,
      provenance: '长来源标识_AutomatedVerificationPipeline_Node22',
      review: 'recheck'
    }],
    notes: [],
    gaps: ['长缺口提示：ContinuousLongGapIdentifierWithoutBreaks_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_验证窄宽折行']
  }
  api.artifacts = async () => ({ ok: true, value: longItems })
  for (const width of [390, 720]) {
    host.style.width = `${width}px`
    await render({ ...baseProps, overview: { ...overviewBase, taskId: `task-w-${width}` } })
    assert.ok(host.textContent.includes('SuperLongUnbrokenIdentifierWithoutSpaces'), `${width}px 容器渲染长中英文成功`)
    assertAllButtonsTyped(`width-${width}`)
    await unmount()
  }

  // 检查 CSS 文件：零硬编码色值、零裸 px 字号、局部前缀、明暗主题令牌与 390/720 折行规则
  const cssText = fs.readFileSync(path.join(root, 'src/renderer/src/components/task/relay-artifacts.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(cssText), false, 'relay-artifacts.css 严禁硬编码颜色')
  assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(cssText), false, 'relay-artifacts.css 严禁裸 px 字号')
  assert.ok(cssText.includes('@container (max-width: 440px)'), 'CSS 含窄容器断点适配 390px 宽')
  assert.ok(cssText.includes('overflow-wrap: anywhere'), 'CSS 含长文本折行保护')
  for (const token of ['--bg', '--bg-raised', '--bg-inset', '--text', '--text-dim', '--border', '--accent', '--accent-soft', '--status-queued-fg', '--status-failed-fg']) {
    assert.ok(cssText.includes(`var(${token})`), `CSS 引用主题令牌 ${token} 以适配亮暗主题`)
  }
  // 校验选择器均带 .relay-artifacts 前缀
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(?:container|media)[^{]*\{/g, '')
  for (const match of stripped.matchAll(/(^|\})\s*([^{}@]+)\{/g)) {
    const selectorList = match[2].trim()
    if (!selectorList) continue
    for (const sel of selectorList.split(',')) {
      assert.ok(sel.trim().startsWith('.relay-artifacts'), `选择器 "${sel.trim()}" 必须以 .relay-artifacts 局部前缀开头`)
    }
  }

  // 确认从未触碰主任务或旁路咨询写接口
  assert.equal(onOverviewCalls, 0, '成果面板不得改动 overview')
  assert.equal(onSentCalls, 0, '成果面板批注与定位不得触发 onSent')
  assert.equal(sideEffectCalls, 0, '成果面板不得调用 overview/policy/preview/ask/close/promote')

  console.log(`smoke-ui-relay-artifacts: ${artifactsCalls.length} artifacts + ${detailCalls.length} detail + ${annotateCalls.length} annotate checks passed`)
} catch (error) {
  console.error('smoke-ui-relay-artifacts FAILED:', error?.message ?? error)
  if (error?.stack) console.error(error.stack)
  process.exitCode = 1
} finally {
  await unmount().catch(() => {})
}
