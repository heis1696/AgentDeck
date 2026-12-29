// useIssueDetails 推送直用专项：JSDOM 挂真实 hook，验证 20 次同版本推送 + refreshKey 变化只有首次三读，
// 以及评论按版本按需单飞、乱序守卫、删除清空、切任务与晚回包、显式刷新、workflow 竞态与旧环境降级。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-issue-details.cjs')
fs.mkdirSync(path.join(root, 'out'), { recursive: true })

const { window } = new JSDOM('<div id=app></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent']) globalThis[key] = window[key]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// —— 桥桩：必须在 bundle import 之前挂上（api.ts 在模块加载期捕获 window.agentdeck）
const stub = {
  counters: { get: 0, comments: 0, runs: 0, update: 0 },
  concurrentComments: 0,
  maxConcurrentComments: 0,
  getDelay: 0,
  commentsDelay: 0,
  runsDelay: 0,
  updateDelay: 0,
  commentsFailure: null,
  updateFailure: null,
  fixtures: new Map(),
  pushListeners: new Set()
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clone = (value) => JSON.parse(JSON.stringify(value))
const fixtureOf = (id) => stub.fixtures.get(id) ?? { issue: null, comments: [], runs: [] }
window.agentdeck = {
  issues: {
    get: async (id) => {
      stub.counters.get++
      await delay(stub.getDelay)
      const issue = fixtureOf(id).issue
      return issue ? clone(issue) : null
    },
    comments: async (id) => {
      stub.counters.comments++
      stub.concurrentComments++
      stub.maxConcurrentComments = Math.max(stub.maxConcurrentComments, stub.concurrentComments)
      try {
        await delay(stub.commentsDelay)
        if (stub.commentsFailure) throw new Error(stub.commentsFailure)
        return clone(fixtureOf(id).comments)
      } finally {
        stub.concurrentComments--
      }
    },
    runs: async (id) => {
      stub.counters.runs++
      await delay(stub.runsDelay)
      return clone(fixtureOf(id).runs)
    },
    update: async (id, patch) => {
      stub.counters.update++
      await delay(stub.updateDelay)
      if (stub.updateFailure) throw new Error(stub.updateFailure)
      const entry = fixtureOf(id)
      if (!entry.issue) return null
      entry.issue = { ...entry.issue, ...patch }
      return clone(entry.issue)
    },
    onUpdated: (cb) => {
      stub.pushListeners.add(cb)
      return () => stub.pushListeners.delete(cb)
    }
  }
}

await build({
  stdin: { resolveDir: root, contents: `
    export { act, createElement } from 'react'
    export { createRoot } from 'react-dom/client'
    export { useIssueDetails } from './src/renderer/src/hooks/useIssueDetails'
    export { createIssueDetailState, mergeRuns, pendingCommentsFetch, reduceIssueDetail, refreshKeyCoveredByPushes } from './src/renderer/src/hooks/issue-detail-state'
  ` },
  outfile, bundle: true, format: 'cjs', platform: 'node', packages: 'external'
})
const bundle = (await import(pathToFileURL(outfile).href)).default
const { act, createElement, createRoot, useIssueDetails, createIssueDetailState, mergeRuns, pendingCommentsFetch, reduceIssueDetail, refreshKeyCoveredByPushes } = bundle

// —— 测试宿主：真实 hook 挂载，capture 反映最近一次渲染的返回值
let capture = {}
function Host({ issueId, refreshKey }) {
  capture = useIssueDetails(issueId, refreshKey)
  return null
}
const app = createRoot(window.document.querySelector('#app'))
const render = async (issueId, refreshKey) => act(async () => { app.render(createElement(Host, { issueId, refreshKey })); await delay(0) })
const unmount = async () => act(async () => { app.render(null) }) // 卸载组件树但保留 root 可复用（重新 render 即全新挂载）
const push = (payload) => act(async () => { for (const cb of [...stub.pushListeners]) cb(payload); await delay(0) })
const flush = async (rounds = 3) => { for (let i = 0; i < rounds; i++) await act(async () => { await delay(0) }) }
const resetCounters = () => {
  stub.counters = { get: 0, comments: 0, runs: 0, update: 0 }
  stub.maxConcurrentComments = 0
  stub.getDelay = 0
  stub.commentsDelay = 0
  stub.runsDelay = 0
  stub.updateDelay = 0
  stub.commentsFailure = null
  stub.updateFailure = null
}
const setFixture = (id, entry) => { stub.fixtures.set(id, entry) }

const mkIssue = (id, title, extra = {}) => ({ id, identifier: `DEMO-${id.slice(4)}`, title, description: '', status: 'in_progress', priority: 'medium', labels: [], position: 0, createdBy: 'user', createdAt: 1000, updatedAt: 1000, taskId: `t_${id.slice(4)}`, ...extra })
const mkRun = (id, issueId, startedAt, extra = {}) => ({ id, issueId, taskId: `t_${issueId.slice(4)}`, trigger: 'manual', prompt: '', status: 'running', startedAt, transcriptEventCount: 0, ...extra })
const mkComment = (id, issueId, content, createdAt) => ({ id, issueId, author: { agentId: 'dev' }, content, reactions: [], createdAt })
const issueUpdate = (issueId, revision, commentsVersion, issue, run) => ({ taskId: `t_${issueId.slice(4)}`, issueId, revision, commentsVersion, issue: issue ?? null, run: run ?? null })

try {
  // ============ S0 纯状态机单元：run 合并 / 降级判据 / 评论拉取判据 / revision 守卫 ============
  {
    const r1 = mkRun('run_1', 'iss_x', 100)
    const r2 = mkRun('run_2', 'iss_x', 200)
    const r3 = mkRun('run_3', 'iss_x', undefined)
    let runs = mergeRuns([], r1)
    runs = mergeRuns(runs, r3)
    runs = mergeRuns(runs, r2)
    assert.deepEqual(runs.map((run) => run.id), ['run_2', 'run_1', 'run_3'], 'run 合并按 startedAt 降序、缺省排最后')
    runs = mergeRuns(runs, { ...r1, status: 'succeeded' })
    assert.equal(runs.length, 3, '同 id 覆盖不追加')
    assert.equal(runs.find((run) => run.id === 'run_1').status, 'succeeded', '同 id 覆盖更新')

    const base = createIssueDetailState('iss_x')
    assert.equal(refreshKeyCoveredByPushes(base), false, '无推送：refreshKey 需降级全读')
    const missingVersion = reduceIssueDetail(base, { type: 'push', payload: issueUpdate('iss_x', 1, undefined, mkIssue('iss_x', 'X'), null) })
    assert.equal(missingVersion.lastPushMissingVersion, true, '推送缺评论版本 → 标记旧环境')
    assert.equal(refreshKeyCoveredByPushes(missingVersion), false, '缺评论版本：refreshKey 需降级全读')
    const covered = reduceIssueDetail(base, { type: 'push', payload: issueUpdate('iss_x', 1, '0', mkIssue('iss_x', 'X'), null) })
    assert.equal(refreshKeyCoveredByPushes(covered), true, '推送存活且版本可用：refreshKey 可跳过全读')

    const started = reduceIssueDetail(base, { type: 'readStart', seq: 1, silent: false })
    const emptyRead = reduceIssueDetail(started, { type: 'readLanded', seq: 1, issue: mkIssue('iss_x', 'X'), comments: [], runs: [] })
    assert.equal(emptyRead.commentsAttributedVersion, '0', '首次全读无评论可识别版本 0')
    assert.equal(pendingCommentsFetch(reduceIssueDetail(emptyRead, { type: 'push', payload: issueUpdate('iss_x', 2, '0', mkIssue('iss_x', 'X2'), null) })), null, '同版本 0 推送不触发评论拉取')
    assert.equal(pendingCommentsFetch({ ...base, issue: mkIssue('iss_x', 'X'), commentsDesiredVersion: 'v1' }), 'v1', '期望版本未归属 → 拉取')
    assert.equal(pendingCommentsFetch({ ...base, issue: mkIssue('iss_x', 'X'), commentsDesiredVersion: 'v1', commentsAttributedVersion: 'v1' }), null, '已归属 → 不拉取')
    assert.equal(pendingCommentsFetch({ ...base, issue: mkIssue('iss_x', 'X'), commentsDesiredVersion: 'v1', commentsInFlight: { seq: 1, version: 'v1' } }), null, '在途单飞覆盖 → 不拉取')
    assert.equal(pendingCommentsFetch({ ...base, issue: mkIssue('iss_x', 'X'), commentsDesiredVersion: 'v1', lastFailedCommentsVersion: 'v1' }), null, '刚失败版本 → 等待重试时机')
    assert.equal(pendingCommentsFetch({ ...base, issue: null, commentsDesiredVersion: 'v1' }), null, 'Issue 已删除 → 不拉取')
    assert.equal(pendingCommentsFetch({ ...base, issue: mkIssue('iss_x', 'X'), commentsDesiredVersion: 'v1', readInFlight: true }), null, '全读在途 → 推迟评论拉取')

    const stale = reduceIssueDetail(covered, { type: 'push', payload: issueUpdate('iss_x', 1, '0', mkIssue('iss_x', '旧回放'), null) })
    assert.equal(stale.issue.title, 'X', 'revision ≤ 已应用：乱序/重复推送丢弃')
    const otherScope = reduceIssueDetail(covered, { type: 'push', payload: issueUpdate('iss_y', 9, '0', mkIssue('iss_y', '别家'), null) })
    assert.equal(otherScope.issue.title, 'X', '非当前 scope 的推送不落地')
    let burst = started
    for (let i = 0; i < 80; i++) {
      burst = reduceIssueDetail(burst, { type: 'push', payload: issueUpdate('iss_x', i, '0', mkIssue('iss_x', 'X'), mkRun('burst_' + i, 'iss_x', i)) })
    }
    const landed = reduceIssueDetail(burst, { type: 'readLanded', seq: 1, issue: null, comments: [], runs: [] })
    assert.equal(landed.runs.length, 80, '初读时的不同 run 不因推送数量而丢失')
    assert.equal(landed.pushedRuns, null)
    const next = reduceIssueDetail(landed, { type: 'push', payload: issueUpdate('iss_x', 80, 'a', landed.issue, null) })
    const fetching = reduceIssueDetail(next, { type: 'commentsStart', version: 'a', seq: 2 })
    const superseded = reduceIssueDetail(fetching, { type: 'push', payload: issueUpdate('iss_x', 81, 'b', landed.issue, null) })
    const late = reduceIssueDetail(superseded, { type: 'commentsLanded', seq: 2, comments: [mkComment('old', 'iss_x', 'late', 0)] })
    assert.deepEqual(late.comments, [], '新版到达后不闪现旧评论')
    assert.equal(pendingCommentsFetch(late), 'b')
    console.log('[ok] S0 纯状态机单元')
  }

  // ============ S1 计数验收：20 次同版本推送 + refreshKey 变化，只有首次三读 ============
  {
    const runA1 = mkRun('run_a1', 'iss_a', 100)
    const runA2 = mkRun('run_a2', 'iss_a', 50)
    setFixture('iss_a', { issue: mkIssue('iss_a', 'A·1'), comments: [], runs: [runA1] })
    resetCounters()
    await render('iss_a', 'r0')
    await flush()
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '首次进入恰好三读')
    assert.equal(capture.loading, false)
    assert.equal(capture.issue.title, 'A·1')

    for (let i = 1; i <= 20; i++) {
      const run = i === 7 ? { ...runA1, status: 'succeeded' } : i === 13 ? runA2 : null
      await push(issueUpdate('iss_a', 100 + i, '0', { ...fixtureOf('iss_a').issue, title: `A·1#${i}`, updatedAt: 1000 + i }, run))
      if (i % 4 === 0) await render('iss_a', `r${i}`)
    }
    await flush()
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '20 次同版本推送 + refreshKey 变化仍只有首次三读')
    assert.equal(capture.issue.title, 'A·1#20', '推送直接更新 issue')
    assert.deepEqual(capture.runs.map((run) => run.id), ['run_a1', 'run_a2'], 'run 按 id 合并且 startedAt 降序')
    assert.equal(capture.runs[0].status, 'succeeded', '同 id run 覆盖，保留旧历史')
    assert.ok(stub.maxConcurrentComments <= 1, '评论请求并发上限 1（同版本推送零回源，计数已断言）')
    console.log('[ok] S1 计数验收（20 推送 + 刷新键 → 三读各 1 次）')
  }

  // ============ S2 评论按版本按需单飞、合并、失败抑制与恢复 ============
  {
    const cB1 = mkComment('c_b1', 'iss_b', '报告 v1', 10)
    const cB2 = mkComment('c_b2', 'iss_b', '报告 v2', 20)
    const cB3 = mkComment('c_b3', 'iss_b', '报告 v3', 30)
    const cB4 = mkComment('c_b4', 'iss_b', '报告 v4', 40)
    const bIssue = mkIssue('iss_b', 'B·1')
    setFixture('iss_b', { issue: bIssue, comments: [cB1], runs: [] })
    resetCounters()
    await unmount()
    await render('iss_b', 'r0')
    await flush()
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '切 Issue 重新三读')

    // 非空评论的全读无法归属版本 → 首次推送校验一次，此后同版本不再拉取
    await push(issueUpdate('iss_b', 200, 'v1', { ...bIssue, title: 'B·1a' }, null))
    await flush()
    assert.equal(stub.counters.comments, 2, '首次推送校验归属（单次）')
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1'])
    setFixture('iss_b', { ...fixtureOf('iss_b'), comments: [cB1, cB2] })
    await push(issueUpdate('iss_b', 201, 'v2', { ...bIssue, title: 'B·1a' }, null))
    await flush(4)
    assert.equal(stub.counters.comments, 3, '版本变化 → 拉取')
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1', '报告 v2'])
    setFixture('iss_b', { ...fixtureOf('iss_b'), comments: [cB1, cB2, cB3] })

    // 单飞：v3 在途时 v4 到达，只允许一个并发，落地后补一轮到 v4
    stub.commentsDelay = 40
    await push(issueUpdate('iss_b', 205, 'v3', { ...bIssue, title: 'B·1a' }, null))
    await push(issueUpdate('iss_b', 206, 'v4', { ...bIssue, title: 'B·1a' }, null))
    await act(async () => { await delay(120) })
    await flush(4)
    assert.equal(stub.counters.comments, 5, 'v3+v4 两轮串行（无并发第二飞）')
    assert.equal(stub.maxConcurrentComments, 1, '单飞：评论请求并发上限 1')
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1', '报告 v2', '报告 v3'])
    stub.commentsDelay = 0
    await push(issueUpdate('iss_b', 207, 'v4', { ...bIssue, title: 'B·1a' }, null))
    await flush()
    assert.equal(stub.counters.comments, 5, '同版本重复推送不再拉取')

    // 失败抑制：失败版本在下次版本变化前不重试；成功恢复清错
    stub.commentsFailure = '评论读取失败'
    setFixture('iss_b', { ...fixtureOf('iss_b'), comments: [cB1, cB2, cB3, cB4] })
    await push(issueUpdate('iss_b', 208, 'v5', { ...bIssue, title: 'B·1a' }, null))
    await flush(4)
    assert.equal(stub.counters.comments, 6, '失败恰一次')
    assert.equal(capture.error, '评论读取失败')
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1', '报告 v2', '报告 v3'], '失败不落地旧数据')
    await push(issueUpdate('iss_b', 209, 'v5', { ...bIssue, title: 'B·1a' }, null))
    await flush()
    assert.equal(stub.counters.comments, 7, '推送重新放开失败版本：每次推送至多重试一次（错误恢复）')
    assert.equal(capture.error, '评论读取失败', '再次失败错误保持')
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1', '报告 v2', '报告 v3'], '失败仍不落地旧数据')
    stub.commentsFailure = null
    await push(issueUpdate('iss_b', 210, 'v6', { ...bIssue, title: 'B·1a' }, null))
    await flush(4)
    assert.deepEqual(capture.comments.map((c) => c.content), ['报告 v1', '报告 v2', '报告 v3', '报告 v4'])
    assert.equal(capture.error, null, '成功恢复清错')
    console.log('[ok] S2 评论按版本按需单飞与失败恢复')
  }

  // ============ S3 乱序 / 重复 revision 守卫 + run 历史合并 ============
  {
    const cIssue = mkIssue('iss_c', 'C·1')
    setFixture('iss_c', { issue: cIssue, comments: [], runs: [] })
    resetCounters()
    await unmount()
    await render('iss_c', 'r0')
    await flush()
    await push(issueUpdate('iss_c', 300, '0', { ...cIssue, title: 'C·2' }, null))
    await push(issueUpdate('iss_c', 301, '0', { ...cIssue, title: 'C·3' }, null))
    await push(issueUpdate('iss_c', 299, '0', { ...cIssue, title: 'C·STALE' }, null))
    await push(issueUpdate('iss_c', 301, '0', { ...cIssue, title: 'C·DUP' }, null))
    assert.equal(capture.issue.title, 'C·3', '乱序回放与重复 revision 不落地')
    await push(issueUpdate('iss_c', 302, '0', { ...cIssue, title: 'C·3' }, mkRun('run_c1', 'iss_c', 80)))
    await push(issueUpdate('iss_c', 303, '0', { ...cIssue, title: 'C·3' }, mkRun('run_c2', 'iss_c', 90)))
    await push(issueUpdate('iss_c', 304, '0', { ...cIssue, title: 'C·3' }, null))
    assert.deepEqual(capture.runs.map((run) => run.id), ['run_c2', 'run_c1'], 'run 合并排序，null run 不清历史')
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '乱序场景零回源')
    console.log('[ok] S3 乱序/重复 revision 守卫')
  }

  // ============ S4 删除清空（null issue 连历史一起清，同包 run 不复活） ============
  {
    await push(issueUpdate('iss_c', 305, '0', null, null))
    assert.equal(capture.issue, null, 'null issue 清空')
    assert.deepEqual(capture.comments, [])
    assert.deepEqual(capture.runs, [])
    await push(issueUpdate('iss_c', 306, '0', null, mkRun('run_c3', 'iss_c', 70)))
    assert.deepEqual(capture.runs, [], '删除推送同包 run 不复活')
    await push(issueUpdate('iss_c', 307, '0', { ...fixtureOf('iss_c').issue, title: 'C·1' }, null))
    assert.equal(capture.issue.title, 'C·1', '后续重建推送可恢复写入')
    console.log('[ok] S4 删除清空')
  }

  // ============ S5 切任务 / 晚回包 / 快速切回 + 跨 scope revision 守卫 ============
  {
    setFixture('iss_b', { issue: mkIssue('iss_b', 'B·1'), comments: [], runs: [] })
    resetCounters()
    await unmount()
    stub.getDelay = 60
    await render('iss_a', 'r0') // A 的初读慢（60ms），不等待直接切 B
    const previous = capture
    await render('iss_b', 'b1') // B 初读同步启动，先落地
    assert.equal(await previous.updateWorkflow('done'), null, '过期的 A 回调不能修改 B')
    assert.equal(stub.counters.update, 0)
    await act(async () => { await delay(120) })
    await flush()
    stub.getDelay = 0
    assert.equal(capture.issue.id, 'iss_b', '晚回包：A 的初读不覆盖 B 的视图')
    assert.equal(capture.issue.title, 'B·1', 'B 数据完整（标题未被 A 污染）')
    assert.equal(capture.issue.identifier, 'DEMO-b')
    assert.equal(stub.counters.get, 2, 'A、B 各一次初读')
    await push(issueUpdate('iss_b', 260, '0', { ...fixtureOf('iss_b').issue, title: 'B·2' }, null))
    assert.equal(capture.issue.title, 'B·2')
    await render('iss_a', 'r0') // 快速切回 A
    await flush()
    assert.equal(capture.issue.id, 'iss_a')
    assert.equal(capture.issue.title, 'A·1', '切回 A 后重新全读')
    await push(issueUpdate('iss_a', 250, '0', { ...fixtureOf('iss_a').issue, title: 'A·STALE-CROSS' }, null))
    assert.equal(capture.issue.title, 'A·1', '跨 scope 的旧 revision 推送被全局守卫丢弃')
    assert.deepEqual(stub.counters, { get: 3, comments: 3, runs: 3, update: 0 }, '切换场景只回源三次三读')
    console.log('[ok] S5 切任务/晚回包/快速切回')
  }

  // ============ S6 显式刷新 + updateWorkflow 与推送竞态 ============
  {
    resetCounters()
    let returned = null
    await act(async () => { returned = await capture.refreshIssue() })
    await flush()
    assert.notEqual(returned, null, 'refreshIssue 返回 Issue')
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '显式刷新回源三读')
    assert.equal(capture.loading, false)

    await act(async () => { await capture.updateWorkflow('done') })
    await flush()
    assert.equal(capture.issue.status, 'done', 'workflow 更新落地')
    assert.equal(fixtureOf('iss_a').issue.status, 'done')
    assert.equal(stub.counters.update, 1)

    // 操作期间推送先到：回包（旧快照）不覆盖推送数据
    stub.updateDelay = 40
    let opResult = null
    await act(async () => {
      const op = capture.updateWorkflow('done')
      for (const cb of [...stub.pushListeners]) cb(issueUpdate('iss_a', 400, '0', { ...fixtureOf('iss_a').issue, title: 'A·1-newer', status: 'done' }, null))
      opResult = await op
      await delay(0)
    })
    await flush()
    assert.notEqual(opResult, null, '回包返回值契约保持（Issue）')
    assert.equal(capture.issue.title, 'A·1-newer', '推送数据优先，操作回包不覆盖')
    stub.updateDelay = 0

    stub.updateFailure = '更新失败'
    let failedResult = null
    await act(async () => { failedResult = await capture.updateWorkflow('in_progress') })
    assert.equal(failedResult, null, '失败返回 null')
    await flush()
    assert.equal(capture.error, '更新失败')
    stub.updateFailure = null
    await push(issueUpdate('iss_a', 401, '0', { ...fixtureOf('iss_a').issue, title: 'A·1-newer' }, null))
    assert.equal(capture.error, null, '推送落地清除过期错误')
    console.log('[ok] S6 显式刷新与 workflow 竞态')
  }

  // ============ S7 无推送旧环境降级 + 版本缺失降级 ============
  {
    setFixture('iss_d', { issue: mkIssue('iss_d', 'D·1'), comments: [], runs: [] })
    resetCounters()
    await unmount()
    await render('iss_d', 'r0')
    await flush()
    await render('iss_d', 'd1')
    await flush()
    assert.deepEqual(stub.counters, { get: 2, comments: 2, runs: 2, update: 0 }, '无推送环境：refreshKey 变化降级全读')
    await render('iss_d', 'd2')
    await flush()
    assert.equal(stub.counters.get, 3, '每次 refreshKey 变化维持旧行为')
    await push(issueUpdate('iss_d', 500, '0', { ...fixtureOf('iss_d').issue, title: 'D·2' }, null))
    await render('iss_d', 'd3')
    await flush()
    assert.equal(stub.counters.get, 3, '推送存活且版本可用后，refreshKey 变化不再回源')
    assert.equal(capture.issue.title, 'D·2')

    setFixture('iss_e', { issue: mkIssue('iss_e', 'E·1'), comments: [], runs: [] })
    resetCounters()
    await unmount()
    await render('iss_e', 'r0')
    await flush()
    await push({ taskId: 't_e', issueId: 'iss_e', revision: 510, issue: { ...fixtureOf('iss_e').issue, title: 'E·2' }, run: null })
    await flush()
    assert.equal(capture.issue.title, 'E·2')
    assert.equal(stub.counters.comments, 2, '缺版本时按推送补读评论，避免遗漏仅评论变化')
    await render('iss_e', 'e1')
    await flush()
    assert.equal(stub.counters.get, 2, '推送缺评论版本（旧主进程）：refreshKey 变化降级全读')
    console.log('[ok] S7 旧环境降级（无推送 / 版本缺失）')
  }

  // ============ S8 初读中推送：推送覆盖旧读快照，run 双向合并 ============
  {
    const runF1 = mkRun('run_f1', 'iss_f', 100)
    const runF2 = mkRun('run_f2', 'iss_f', 90)
    setFixture('iss_f', { issue: mkIssue('iss_f', 'F·1'), comments: [], runs: [runF1] })
    resetCounters()
    stub.getDelay = 60
    stub.runsDelay = 60
    await unmount()
    await render('iss_f', 'r0') // 初读在途
    assert.equal(capture.loading, true, '初读期间加载态')
    await push(issueUpdate('iss_f', 600, '0', { ...fixtureOf('iss_f').issue, title: 'F·2' }, runF2))
    assert.equal(capture.issue.title, 'F·2', '初读中推送即时可见')
    await act(async () => { await delay(120) })
    await flush(4)
    stub.getDelay = 0
    stub.runsDelay = 0
    assert.equal(capture.loading, false)
    assert.equal(capture.issue.title, 'F·2', '读落地不回退到旧快照')
    assert.deepEqual(capture.runs.map((run) => run.id), ['run_f1', 'run_f2'], '读快照 + 在途推送 run 双向合并')
    assert.deepEqual(stub.counters, { get: 1, comments: 1, runs: 1, update: 0 }, '初读中推送不额外回源（空评论归属 0）')
    console.log('[ok] S8 初读中推送')
  }

  // ============ S9 卸载：退订 + 在途回包不抛错 ============
  {
    await push(issueUpdate('iss_f', 601, 'f2', { ...fixtureOf('iss_f').issue, title: 'F·2' }, null))
    stub.commentsDelay = 50
    await flush() // 触发评论在途请求
    await unmount()
    assert.equal(stub.pushListeners.size, 0, '卸载退订 issues:updated')
    await act(async () => { await delay(100) })
    await flush()
    assert.equal(stub.pushListeners.size, 0, '晚到回包不复活订阅、不抛错')
    console.log('[ok] S9 卸载退订与在途回包')
  }

  console.log('✅ ISSUE DETAILS PUSH SMOKE PASSED (S0–S9)')
} catch (error) {
  console.error('✗ ISSUE DETAILS PUSH SMOKE FAILED:', error)
  process.exitCode = 1
} finally {
  try { act(() => { app.render(null) }) } catch { /* 已卸载 */ }
  window.close()
  fs.rmSync(outfile, { force: true })
  // JSDOM/react-dom 会保留句柄：显式退出（成功 0，断言失败非零），不等句柄自然排空
  process.exit(process.exitCode || 0)
}
