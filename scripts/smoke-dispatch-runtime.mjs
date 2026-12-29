// P-1 单 1B 运行时采集与运行语义不变性冒烟（断言 11–14, 16, 20–28, 30；15/17/18/19/29 另在对应专项脚本）。
// 运行：node scripts/smoke-dispatch-runtime.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-p1-1b-bundles-'))

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(predicate, timeoutMs = 20_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await sleep(intervalMs)
  }
  return undefined
}

async function waitTerminal(store, taskId, timeoutMs = 20_000) {
  return waitFor(() => {
    const t = store.get(taskId)
    return t && (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') ? t : undefined
  }, timeoutMs)
}

async function mcpPost(endpoint, body) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

async function mcpCall(endpoint, name, args = {}, id = 1) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { httpStatus: res.status, isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

const electronStub = {
  name: 'electron-stub',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: `
        export const ipcMain = {
          handle: (ch, fn) => {
            if (!globalThis.__p1RuntimeIpcHandlers) globalThis.__p1RuntimeIpcHandlers = new Map()
            globalThis.__p1RuntimeIpcHandlers.set(ch, fn)
          }
        }
        export const BrowserWindow = { getAllWindows: () => [] }
        export const app = { getPath: () => '' }
      `,
      loader: 'js'
    }))
  }
}

const fakeZcodePlugin = {
  name: 'p1-fake-zcode',
  setup(b) {
    b.onResolve({ filter: /backends\/zcode$/ }, () => ({ path: 'zcode', namespace: 'p1-zcode' }))
    b.onLoad({ filter: /.*/, namespace: 'p1-zcode' }, () => ({
      loader: 'js',
      contents: `
        let seq = 0
        export const createZcodeBackend = () => ({
          id: 'zcode',
          label: 'p1 zcode',
          supportsResume: true,
          async probe() { return { ok: true, detail: 'ok' } },
          async start({ events, turn }) {
            const id = ++seq
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'zcode-start-' + id }, turn)
              events.onTurnEnd({ ok: true, response: 'zcode-start-' + id }, turn)
            })
            return {
              sessionId: 'sess_p1_zcode_' + id,
              turnScoped: true,
              async send(_content, nextTurn) {
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: 'zcode-send-' + id }, nextTurn)
                  events.onTurnEnd({ ok: true, response: 'zcode-send-' + id }, nextTurn)
                })
              },
              async stop() {},
              async close() {}
            }
          }
        })
      `
    }))
  }
}

async function bundleMod(relSrc, outName, extraPlugins = []) {
  const outfile = path.join(bundleDir, outName)
  await build({
    entryPoints: [path.join(root, relSrc)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    ...(extraPlugins.length ? { plugins: extraPlugins } : { external: ['electron'] }),
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [
  { TaskStore },
  { IssueStore },
  { TaskService },
  runnerMod,
  transferMod,
  { registerTaskIpc },
  { startSidecarServer },
  identityMod,
  sharedTypesMod
] = await Promise.all([
  bundleMod('src/main/store.ts', 'store.cjs'),
  bundleMod('src/main/issue-store.ts', 'issue-store.cjs'),
  bundleMod('src/main/task-service.ts', 'task-service.cjs'),
  bundleMod('src/main/runner.ts', 'runner.cjs'),
  bundleMod('src/main/transfer.ts', 'transfer.cjs'),
  bundleMod('src/main/ipc/tasks.ts', 'ipc-tasks.cjs', [electronStub]),
  bundleMod('src/main/sidecar-server.ts', 'sidecar-server.cjs', [fakeZcodePlugin]),
  bundleMod('src/shared/dispatch-identity.ts', 'dispatch-identity.cjs'),
  bundleMod('src/shared/types.ts', 'types.cjs')
])

const { TaskRunner, setDispatchAckWindowForTest } = runnerMod
const { extractRequestSpanStamp, deriveSegmentId } = identityMod
const { extractProtocolAction } = sharedTypesMod

function makeSimpleBackend(id, opts = {}) {
  let startCount = 0
  let sendCount = 0
  return {
    id,
    label: id,
    supportsResume: opts.supportsResume !== false,
    ...(opts.delegationTransport ? { delegationTransport: opts.delegationTransport } : {}),
    ...(opts.systemPromptMode ? { systemPromptMode: opts.systemPromptMode } : {}),
    get startCount() { return startCount },
    get sendCount() { return sendCount },
    async probe() { return { ok: true, detail: id } },
    async start(ctx) {
      startCount++
      const { events, turn } = ctx
      if (opts.onStart) return opts.onStart(ctx, startCount)
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: `${id}:start#${startCount}` }, turn)
        events.onTurnEnd({ ok: true, response: `${id}:start#${startCount}` }, turn)
      })
      return {
        sessionId: `sess_${id}_${startCount}`,
        turnScoped: true,
        async send(content, nextTurn) {
          sendCount++
          if (opts.onSend) return opts.onSend({ content, nextTurn, events, sendCount })
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `${id}:send#${sendCount}` }, nextTurn)
            events.onTurnEnd({ ok: true, response: `${id}:send#${sendCount}` }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
}

const LEADER_TEAM = [
  { id: 'L1', name: 'Boss', backend: 'fake', role: '领队', systemPrompt: '', subordinates: ['W1', 'W2'] },
  { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'W2', name: 'Beta', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'SOLO', name: 'SoloDev', backend: 'fake', role: '工程师', systemPrompt: '' }
]

const tempDirs = []
function mkTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

try {
  // =========================================================================
  // 断言 11：首条任务启动（requestSpanId、segmentId、user 事件 opened 戳、origin 'create'）
  // =========================================================================
  console.log('断言 11：首条任务启动盖戳与跨度投影：')
  {
    const dir = mkTempDir('p1-11-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    const runner = new TaskRunner(store, new Map([['fake', makeSimpleBackend('fake')]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const leaderTask = service.create({ title: '领队首跑', prompt: '做功能 A', workdir: '', backend: 'fake', agentId: 'L1' })
    ok(leaderTask.requestSpanId === undefined, '11a 创建顶层任务时尚未写 requestSpanId（留待首次启动）')
    runner.enqueue(leaderTask)
    const fin = await waitTerminal(store, leaderTask.id)
    const events = store.readEvents(leaderTask.id)
    const userEv = events.find((e) => e.kind === 'user')
    const stamp = extractRequestSpanStamp(userEv)
    const span = fin?.dispatchLedger?.spans?.[0]

    ok(fin?.status === 'done', '11a 领队首跑完成')
    ok(typeof fin?.requestSpanId === 'string' && fin.requestSpanId.startsWith('rsp_'), '11a Task.requestSpanId 已生成 rsp_ 前缀')
    ok(fin?.segmentId === deriveSegmentId(leaderTask.id), '11a Task.segmentId 为确定性 seg_<id>')
    ok(stamp?.id === fin?.requestSpanId && stamp?.opened === true && stamp?.leaderCapable === true, '11a 首条 user 事件带 opened+leaderCapable 戳')
    ok(userEv?.text === '做功能 A', '11a user 事件正文原样不变')
    ok(span?.id === fin?.requestSpanId && span?.origin === 'create' && span?.leaderCapable === true && span?.segmentId === fin?.segmentId, '11a 账里存在 origin=create 跨度')

    // 单兵（无队员）不应标记 leaderCapable
    const soloTask = service.create({ title: '单兵首跑', prompt: '修小错', workdir: '', backend: 'fake', agentId: 'SOLO' })
    runner.enqueue(soloTask)
    const soloFin = await waitTerminal(store, soloTask.id)
    const soloStamp = extractRequestSpanStamp(store.readEvents(soloTask.id).find((e) => e.kind === 'user'))
    ok(soloFin?.status === 'done' && !!soloFin.requestSpanId && soloStamp?.opened === true && soloStamp?.leaderCapable === undefined, '11b 单兵首跑带 opened 但不带 leaderCapable')
    ok(soloFin?.dispatchLedger?.spans?.[0]?.leaderCapable === undefined, '11b 单兵跨度记录不带 leaderCapable')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 12 & 13：用户续聊五条路径开新跨度并关闭旧跨度；七条非新跨度路径沿用；显式接力复用后继带原戳
  // =========================================================================
  console.log('断言 12 & 13：续聊五条用户路径开新跨度、七条非用户路径沿用与显式接力复用：')
  {
    const dir = mkTempDir('p1-12-')
    const store = new TaskStore(dir)
    const issueStore = new IssueStore(dir)
    const service = new TaskService({ store, issueStore })
    let releaseRunningTurn = null
    let runningStarted = null
    let holdNextSend = false
    const fakeBackend = makeSimpleBackend('fake', {
      onSend({ nextTurn, events }) {
        if (holdNextSend) {
          holdNextSend = false
          runningStarted?.()
          new Promise((resolve) => { releaseRunningTurn = resolve }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'held-done' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'held-done' }, nextTurn)
          })
          return
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok-reply' }, nextTurn)
          events.onTurnEnd({ ok: true, response: 'ok-reply' }, nextTurn)
        })
      }
    })
    const runner = new TaskRunner(store, new Map([['fake', fakeBackend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    // 注册 IPC 处理器以走真实 IPC 通道（路径 1）
    globalThis.__p1RuntimeIpcHandlers = new Map()
    registerTaskIpc({
      store,
      issueStore,
      runner,
      getWindow: () => null,
      publishIssueUpdate: () => {},
      meetingController: undefined
    })
    const ipcFollowUp = globalThis.__p1RuntimeIpcHandlers.get('tasks:followup')

    const t = service.create({ title: '五路径续聊', prompt: '首条需求', workdir: '', backend: 'fake', agentId: 'L1' })
    runner.enqueue(t)
    await waitTerminal(store, t.id)
    const span0 = store.get(t.id).requestSpanId
    ok(!!span0 && store.get(t.id).dispatchLedger.spans.length === 1, '12 前置：首跑后恰 1 个跨度')

    // 路径 1：IPC tasks:followup
    const rIpc = await ipcFollowUp(null, t.id, '路径1 IPC 续聊')
    ok(rIpc.ok, '12-路径1 IPC 续聊成功')
    const after1 = store.get(t.id)
    const span1 = after1.requestSpanId
    ok(span1 !== span0 && after1.dispatchLedger.spans.length === 2, '12-路径1 IPC 新开跨度')
    ok(after1.dispatchLedger.spans[0].closeState === 'settled' && typeof after1.dispatchLedger.spans[0].closedAt === 'number', '12-路径1 上一跨度被关闭')
    ok(after1.dispatchLedger.spans[1].origin === 'followup', '12-路径1 新跨度 origin=followup')

    // 路径 2：入队即转续聊（done 快路径 enqueuePendingFollowUp）
    const rDirect = await runner.enqueuePendingFollowUp(t.id, '路径2 入队即转续聊')
    ok(rDirect.ok && rDirect.dispatched === true, '12-路径2 入队即转续聊成功')
    await waitTerminal(store, t.id)
    const after2 = store.get(t.id)
    const span2 = after2.requestSpanId
    ok(span2 !== span1 && after2.dispatchLedger.spans.length === 3 && after2.dispatchLedger.spans[1].closeState === 'settled', '12-路径2 入队即转续聊新开跨度并关闭上一跨度')

    // 路径 3：队列自动发送（running 时入队 → done 自动派发）
    holdNextSend = true
    const startedP = new Promise((r) => { runningStarted = r })
    const p3 = runner.followUp(t.id, '占位运行回合', { origin: 'user' })
    await startedP
    const span3Hold = store.get(t.id).requestSpanId
    const rQueue = await runner.enqueuePendingFollowUp(t.id, '路径3 队列自动发送')
    ok(rQueue.ok && rQueue.queued === true, '12-路径3 运行中成功入队')
    releaseRunningTurn()
    await p3
    // 等队列自动派发并跑完
    await waitFor(() => {
      const cur = store.get(t.id)
      return cur?.status === 'done' && cur.requestSpanId !== span3Hold && !cur.pendingFollowUps?.length
    }, 10_000)
    const after3 = store.get(t.id)
    const span3 = after3.requestSpanId
    ok(span3 !== span3Hold && after3.dispatchLedger.spans.some((s) => s.id === span3Hold && s.closeState === 'settled'), '12-路径3 队列自动发送新开跨度并关闭上一跨度')

    // 路径 4：立即发送（sendFollowUpNow 打断运行中任务）
    holdNextSend = true
    const startedP4 = new Promise((r) => { runningStarted = r })
    void runner.followUp(t.id, '将被打断的回合', { origin: 'user', wait: false })
    await startedP4
    const span4Before = store.get(t.id).requestSpanId
    const rNow = await runner.sendFollowUpNow(t.id, { content: '路径4 立即发送' })
    ok(rNow.ok && rNow.interrupted === true, '12-路径4 立即发送打断成功')
    await waitTerminal(store, t.id)
    const after4 = store.get(t.id)
    const span4 = after4.requestSpanId
    ok(span4 !== span4Before && after4.dispatchLedger.spans.find((s) => s.id === span4Before)?.closeState === 'superseded', '12-路径4 立即发送新开跨度且上一跨度 closeState=superseded')

    // 路径 5：sidecar tasks.followup
    const scDir = mkTempDir('p1-12-sc-')
    const scServer = startSidecarServer({ port: 0, token: 'tok_p1_12', userDataDir: scDir, instanceId: 'sc-p1-12' })
    try {
      const port = await scServer.ready
      const scRpc = async (method, params = {}) => {
        const r = await fetch(`http://127.0.0.1:${port}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_p1_12' },
          body: JSON.stringify({ id: '1', method, params })
        })
        return r.json()
      }
      const createdSc = await scRpc('tasks.create', { input: { title: 'Sidecar 续聊', prompt: '首条', workdir: '', backend: 'zcode', startNow: false } })
      const scTaskId = createdSc.result?.id
      await scRpc('tasks.start', { id: scTaskId })
      await waitFor(() => new TaskStore(scDir).get(scTaskId)?.status === 'done', 10_000)
      const scSpan0 = new TaskStore(scDir).get(scTaskId)?.requestSpanId
      const scJson = await scRpc('tasks.followup', { id: scTaskId, content: '路径5 Sidecar 续聊' })
      await waitFor(() => {
        const cur = new TaskStore(scDir).get(scTaskId)
        return cur?.status === 'done' && cur.requestSpanId && cur.requestSpanId !== scSpan0
      }, 10_000)
      const reloadedSc = new TaskStore(scDir).get(scTaskId)
      ok(scJson.ok && !!scSpan0 && reloadedSc?.requestSpanId && reloadedSc.requestSpanId !== scSpan0, '12-路径5 sidecar tasks.followup 新开跨度')
      ok(reloadedSc?.dispatchLedger?.spans.find((s) => s.id === scSpan0)?.closeState === 'settled', '12-路径5 sidecar 关闭上一跨度')
    } finally {
      await scServer.close()
    }

    // ---- 七条不新建跨度的路径 ----
    const countSpans = (id) => store.get(id)?.dispatchLedger?.spans.length ?? 0
    const curSpan = store.get(t.id).requestSpanId
    const spanCountBeforeNonUser = countSpans(t.id)

    // 1) 选项回答（answerUserQuestion）
    store.update(t.id, {
      pendingQuestion: {
        questionId: 'q_p1_12', status: 'pending', title: '确认方案', createdAt: Date.now(),
        questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }]
      }
    })
    const rAns = await runner.answerUserQuestion(t.id, { questionId: 'q_p1_12', action: 'submit', answers: [{ question: '选哪个？', selected: ['A'] }] })
    ok(rAns.ok, '12-非新跨度1 选项回答提交成功')
    await waitTerminal(store, t.id)
    const userAfterAns = store.readEvents(t.id).filter((e) => e.kind === 'user').at(-1)
    const stampAfterAns = extractRequestSpanStamp(userAfterAns)
    ok(store.get(t.id).requestSpanId === curSpan && countSpans(t.id) === spanCountBeforeNonUser && stampAfterAns?.id === curSpan && stampAfterAns?.opened === undefined, '12-非新跨度1 选项回答沿用跨度且 user 戳无 opened')

    // 2) Goal 同会话续轮（无 origin）
    const rGoal = await runner.followUp(t.id, 'Goal 自动续轮提示')
    ok(rGoal.ok && store.get(t.id).requestSpanId === curSpan && countSpans(t.id) === spanCountBeforeNonUser, '12-非新跨度2 Goal 同会话续轮不新建跨度')

    // 3) 显式接力（relay: true, origin: 'user'）无后继时进入会话也不新建跨度
    const rRelay = await runner.followUp(t.id, '进入下一阶段', { relay: true, origin: 'user' })
    ok(rRelay.ok && store.get(t.id).requestSpanId === curSpan && countSpans(t.id) === spanCountBeforeNonUser, '12-非新跨度3 显式接力不新建跨度')

    // 断言 13：显式接力复用已有后继 → user 事件带原跨度戳，不多开
    const successor = service.createHandoffTask({ sourceTaskId: t.id, issueId: t.issueId, brief: '阶段二任务', start: 'parked' })
    ok(!!successor && successor.requestSpanId === curSpan, '13 前置：后继已继承原跨度')
    const userCountBeforeReuse = store.readEvents(t.id).filter((e) => e.kind === 'user').length
    const rReuse = await runner.followUp(t.id, '复用已有后继接力', { relay: true, origin: 'user' })
    const userEventsAfterReuse = store.readEvents(t.id).filter((e) => e.kind === 'user')
    const reuseStamp = extractRequestSpanStamp(userEventsAfterReuse.at(-1))
    ok(rReuse.ok && userEventsAfterReuse.length === userCountBeforeReuse + 1, '13 显式接力复用已有后继写入 user 事件')
    ok(reuseStamp?.id === curSpan && reuseStamp?.opened === undefined && countSpans(t.id) === spanCountBeforeNonUser, '13 复用后继的 user 事件带原跨度戳且不新开跨度')
    await waitTerminal(store, successor.id)

    // 4) 咨询与脑内会议子单续聊（无 origin）
    const consultChild = service.createChildTask({
      title: '咨询', prompt: '咨询问题', workdir: '', backend: 'fake', parentTaskId: t.id, workerIndex: 1,
      suppressIssue: true, consult: { consultId: 'cns_1', parentTaskId: t.id, targetAgentId: 'W1', targetName: 'Alpha', round: 1 }
    })
    runner.enqueue(consultChild)
    await waitTerminal(store, consultChild.id)
    const consultSpan0 = store.get(consultChild.id).requestSpanId
    const rConsult = await runner.followUp(consultChild.id, '追问咨询细节')
    ok(rConsult.ok && store.get(consultChild.id).requestSpanId === consultSpan0 && store.get(consultChild.id).dispatchLedger.spans.length === 1, '12-非新跨度4a 咨询续聊不新建跨度')

    const councilChild = service.createChildTask({
      title: '脑内会议成员', prompt: '发言', workdir: '', backend: 'fake', parentTaskId: t.id, workerIndex: 2,
      suppressIssue: true, council: { councilId: 'ccl_1', parentTaskId: t.id, memberId: 'm1', memberName: '分身1', rolePrompt: '审视', round: 1 }
    })
    runner.enqueue(councilChild)
    await waitTerminal(store, councilChild.id)
    const councilSpan0 = store.get(councilChild.id).requestSpanId
    const rCouncil = await runner.followUp(councilChild.id, '第二轮发言')
    ok(rCouncil.ok && store.get(councilChild.id).requestSpanId === councilSpan0 && store.get(councilChild.id).dispatchLedger.spans.length === 1, '12-非新跨度4b 脑内会议续聊不新建跨度')

    // 5) 领队追问子单（无 origin）
    const workerChild = service.createChildTask({
      title: '子单', prompt: '实现', workdir: '', backend: 'fake', parentTaskId: t.id, workerIndex: 3,
      requestSpanId: curSpan, segmentId: store.get(t.id).segmentId
    })
    runner.enqueue(workerChild)
    await waitTerminal(store, workerChild.id)
    const rChildFu = await runner.followUp(workerChild.id, '补充单测')
    ok(rChildFu.ok && store.get(workerChild.id).requestSpanId === curSpan && store.get(workerChild.id).dispatchLedger.spans.length === 1, '12-非新跨度5 领队追问子单不新建跨度')

    // 6) 自动重试 & 7) 手动重跑：沿用原跨度，不新建，user 戳无 opened
    let failOnce = true
    const retryBackend = makeSimpleBackend('retryfake', {
      onStart({ events, turn }, n) {
        if (failOnce) {
          failOnce = false
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
        } else {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `ok#${n}` }, turn)
            events.onTurnEnd({ ok: true, response: `ok#${n}` }, turn)
          })
        }
        return { sessionId: `sess_rt_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const rtRunner = new TaskRunner(store, new Map([['retryfake', retryBackend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 }))
    rtRunner.attachTeam(() => LEADER_TEAM)
    const rtTask = service.create({ title: '重试与重跑', prompt: '执行', workdir: '', backend: 'retryfake', agentId: 'L1' })
    rtRunner.enqueue(rtTask)
    await waitFor(() => store.get(rtTask.id)?.status === 'done', 10_000)
    const rtAfterAuto = store.get(rtTask.id)
    const rtUserEvents1 = store.readEvents(rtTask.id).filter((e) => e.kind === 'user')
    ok(rtAfterAuto.dispatchLedger.spans.length === 1 && rtUserEvents1.length === 2, '12-非新跨度6 自动重试不新建跨度')
    ok(extractRequestSpanStamp(rtUserEvents1[0])?.opened === true && extractRequestSpanStamp(rtUserEvents1[1])?.opened === undefined && extractRequestSpanStamp(rtUserEvents1[1])?.id === rtAfterAuto.requestSpanId, '12-非新跨度6 自动重试首条带 opened、重试条沿用且不带 opened')

    // 手动重跑
    store.update(rtTask.id, { status: 'queued', startedAt: undefined, endedAt: undefined, runId: undefined, executionOwner: undefined, sessionId: undefined })
    rtRunner.enqueue(store.get(rtTask.id))
    await waitTerminal(store, rtTask.id)
    const rtAfterManual = store.get(rtTask.id)
    const rtUserEvents2 = store.readEvents(rtTask.id).filter((e) => e.kind === 'user')
    ok(rtAfterManual.requestSpanId === rtAfterAuto.requestSpanId && rtAfterManual.dispatchLedger.spans.length === 1, '12-非新跨度7 手动重跑沿用跨度且不重复开投影')
    ok(extractRequestSpanStamp(rtUserEvents2[2])?.opened === undefined && extractRequestSpanStamp(rtUserEvents2[2])?.id === rtAfterManual.requestSpanId, '12-非新跨度7 手动重跑 user 戳沿用且无 opened')

    // 旧任务（无身份）收到非用户续聊：保持无戳，不建账
    const legacyTask = store.create({ title: '无身份旧任务', prompt: 'old', workdir: '', backend: 'fake', agentId: 'L1' })
    store.update(legacyTask.id, { status: 'done', runId: 'run_legacy', sessionId: 'sess_legacy', endedAt: Date.now() })
    const rLegacy = await runner.followUp(legacyTask.id, '非用户系统续聊')
    const legacyAfter = store.get(legacyTask.id)
    const legacyUserEv = store.readEvents(legacyTask.id).find((e) => e.kind === 'user')
    ok(rLegacy.ok && legacyAfter.requestSpanId === undefined && legacyAfter.dispatchLedger === undefined && legacyUserEv?.data === undefined, '12-旧任务无身份非用户续聊保持无戳且不建账')

    await rtRunner.shutdown()
    await runner.shutdown()
  }

  // =========================================================================
  // 断言 14：closeState 五例（立即发送打断 / 普通取消 / 正常完成 / 失败 / 子单自动重试退避中）
  // =========================================================================
  console.log('断言 14：closeState 五例与 hasOutstanding：')
  {
    const dir = mkTempDir('p1-14-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    // 14a: 正常完成 → settled；失败任务 → incomplete；普通取消（带未了子单）→ cancelled + hasOutstanding；立即发送打断（带未了子单）→ superseded + hasOutstanding
    let holdTurn = false
    let onHoldStart = null
    let releaseHoldTurn = null
    let failNextTurn = false
    const leadBackend = makeSimpleBackend('fake', {
      onSend({ nextTurn, events }) {
        if (holdTurn) {
          holdTurn = false
          onHoldStart?.()
          new Promise((resolve) => { releaseHoldTurn = resolve }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'held-finished' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'held-finished' }, nextTurn)
          })
          return
        }
        if (failNextTurn) {
          failNextTurn = false
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'fatal failure' }, nextTurn))
          return
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, nextTurn)
          events.onTurnEnd({ ok: true, response: 'done' }, nextTurn)
        })
      }
    })
    let holdWorker = false
    let workerFailRetry = false
    const workerBackend = makeSimpleBackend('worker', {
      onStart({ events, turn }, n) {
        if (workerFailRetry) {
          workerFailRetry = false
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: `sw_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (holdWorker) {
          return { sessionId: `sw_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'w-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'w-done' }, turn)
        })
        return { sessionId: `sw_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const runner = new TaskRunner(
      store,
      new Map([['fake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 60_000 })
    )
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const t = service.create({ title: 'closeState 集合', prompt: '首条', workdir: '', backend: 'fake', agentId: 'L1' })
    runner.enqueue(t)
    await waitTerminal(store, t.id)
    const spanSettled = store.get(t.id).requestSpanId

    // 正常完成 → settled
    await runner.followUp(t.id, '续聊1', { origin: 'user' })
    const sSettled = store.get(t.id).dispatchLedger.spans.find((s) => s.id === spanSettled)
    ok(sSettled?.closeState === 'settled' && sSettled?.hasOutstanding === undefined, '14a 正常完成 closeState=settled 且无 hasOutstanding')

    // 失败（领队失败）→ incomplete
    failNextTurn = true
    await runner.followUp(t.id, '将失败的回合', { origin: 'user' })
    const spanFailed = store.get(t.id).requestSpanId
    ok(store.get(t.id).status === 'failed', '14b 前置：领队回合失败')
    await runner.followUp(t.id, '失败后续聊', { origin: 'user' })
    const sFailed = store.get(t.id).dispatchLedger.spans.find((s) => s.id === spanFailed)
    ok(sFailed?.closeState === 'incomplete', `14b 失败回合 closeState=incomplete（实际 ${sFailed?.closeState}）`)

    // 普通取消（带未了子单）→ cancelled + hasOutstanding
    holdTurn = true
    holdWorker = true
    const pCancelHold = new Promise((r) => { onHoldStart = r })
    void runner.followUp(t.id, '将被普通取消', { origin: 'user', wait: false })
    await pCancelHold
    const spanCancelled = store.get(t.id).requestSpanId
    const cForCancel = await runner.spawnDelegateChild(t.id, { to: 'Alpha', prompt: '在途单1' }, store.get(t.id).runId)
    ok(!!cForCancel, '14c 前置：已建出子单')
    await runner.cancel(t.id, { reason: '用户停止' })
    // 外部 followUp 不能伪造 superseded（即使传额外字段）
    await runner.followUp(t.id, '取消后续聊', { origin: 'user', supersededPreviousRun: true })
    const sCancelled = store.get(t.id).dispatchLedger.spans.find((s) => s.id === spanCancelled)
    ok(sCancelled?.closeState === 'cancelled' && sCancelled?.hasOutstanding === true, `14c 普通取消（有未了交付）closeState=cancelled 且 hasOutstanding=true（实际 ${sCancelled?.closeState}/${sCancelled?.hasOutstanding}）`)

    // 立即发送打断（带未了子单）→ superseded + hasOutstanding
    holdTurn = true
    const pSupHold = new Promise((r) => { onHoldStart = r })
    void runner.followUp(t.id, '将被立即发送打断', { origin: 'user', wait: false })
    await pSupHold
    const spanSup = store.get(t.id).requestSpanId
    const cForSup = await runner.spawnDelegateChild(t.id, { to: 'Alpha', prompt: '在途单2' }, store.get(t.id).runId)
    ok(!!cForSup, '14d 前置：已建出子单')
    const rSup = await runner.sendFollowUpNow(t.id, { content: '立即发送覆盖' })
    ok(rSup.ok && rSup.interrupted === true, '14d 立即发送成功打断')
    await waitTerminal(store, t.id)
    const sSup = store.get(t.id).dispatchLedger.spans.find((s) => s.id === spanSup)
    ok(sSup?.closeState === 'superseded' && sSup?.hasOutstanding === true, `14d 立即发送打断（有未了交付）closeState=superseded 且 hasOutstanding=true（实际 ${sSup?.closeState}/${sSup?.hasOutstanding}）`)

    // 子单处于自动重试退避中 → incomplete
    holdWorker = false
    workerFailRetry = true
    holdTurn = true
    const pBackoffHold = new Promise((r) => { onHoldStart = r })
    const pBackoffTurn = runner.followUp(t.id, '派单并让子单进入退避', { origin: 'user' })
    await pBackoffHold
    const spanBackoff = store.get(t.id).requestSpanId
    const cBackoff = await runner.spawnDelegateChild(t.id, { to: 'Alpha', prompt: '限流退避子单' }, store.get(t.id).runId)
    ok(!!cBackoff, '14e 前置：退避子单已建出')
    await waitFor(() => store.get(cBackoff.id)?.status === 'failed' && runner.hasPendingRetry(cBackoff.id), 10_000)
    ok(store.get(cBackoff.id)?.status === 'failed' && runner.hasPendingRetry(cBackoff.id), '14e 前置：子单处于 failed + 自动重试退避中')
    releaseHoldTurn()
    await pBackoffTurn
    // 领队本身状态为 done，此时用户发起新续聊 → 上一跨度因该子单退避中判定为 incomplete
    await runner.followUp(t.id, '退避期间发起新需求', { origin: 'user' })
    const sBackoff = store.get(t.id).dispatchLedger.spans.find((s) => s.id === spanBackoff)
    ok(sBackoff?.closeState === 'incomplete', `14e 子单自动重试退避中 closeState=incomplete（实际 ${sBackoff?.closeState}）`)

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 16：护栏拒绝计入 guard 且无受理记录；父单/Run 已失效返回空不误记 guard、不污染新跨度
  // =========================================================================
  console.log('断言 16：护栏拒绝记 guard，失效 Run 不误记且不污染新跨度：')
  {
    const dir = mkTempDir('p1-16-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    let releaseStart16 = null
    let onStart16 = null
    const holdLead16 = makeSimpleBackend('fake', {
      onStart({ events, turn }) {
        onStart16?.()
        new Promise((r) => { releaseStart16 = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'done16' }, turn)
          events.onTurnEnd({ ok: true, response: 'done16' }, turn)
        })
        return {
          sessionId: 'sess_16',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done16-2' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done16-2' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    })
    const runner = new TaskRunner(store, new Map([['fake', holdLead16]]), () => ({
      concurrency: 2, mode: 'yolo', notify: false, delegateMaxDepth: 2, delegateMaxTotalRounds: 1
    }))
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const t = service.create({ title: '护栏测试', prompt: 'p', workdir: '', backend: 'fake', agentId: 'L1' })
    const started16 = new Promise((r) => { onStart16 = r })
    runner.enqueue(t)
    await started16
    const span1 = store.get(t.id).requestSpanId
    const run1 = store.get(t.id).runId

    // 1) 未知队员 → guard
    const g1 = await runner.spawnDelegateChild(t.id, { to: 'Ghost', prompt: '干活' }, run1)
    ok(g1 === null, '16a 未知队员返回 null')
    // 2) 防环（派给自己）→ guard
    const g2 = await runner.spawnDelegateChild(t.id, { to: 'Boss', prompt: '自派' }, run1)
    ok(g2 === null, '16b 防环/非下属返回 null')

    const ledgerAfterGuard = store.get(t.id).dispatchLedger
    const sp1 = ledgerAfterGuard.spans.find((s) => s.id === span1)
    ok(sp1?.rejections?.count === 2 && sp1?.rejections?.byCode?.guard === 2 && ledgerAfterGuard.records.length === 0,
      `16a/b 护栏拒绝计入 guard（count=${sp1?.rejections?.count}）且不产生受理记录（records=${ledgerAfterGuard.records.length}）`)
    ok((sp1?.rejections?.last?.reason?.length ?? 0) > 0 && (sp1?.rejections?.last?.reason?.length ?? 999) <= 80, '16a/b guard 拒因摘录 ≤80 字')

    // 结束首回合后，切换至新跨度 span2 + run2，再拿过期 run1 调 spawnDelegateChild → inactive，不记 guard、不污染 span2
    releaseStart16()
    await waitTerminal(store, t.id)
    await runner.followUp(t.id, '开启新跨度', { origin: 'user' })
    const span2 = store.get(t.id).requestSpanId
    const staleRes = await runner.spawnDelegateChild(t.id, { to: 'Ghost', prompt: '过期 run 派单' }, run1)
    const missingParentRes = await runner.spawnDelegateChild('t_not_exists', { to: 'Alpha', prompt: '无父单' }, 'run_x')
    const afterStale = store.get(t.id).dispatchLedger
    const sp1Now = afterStale.spans.find((s) => s.id === span1)
    const sp2Now = afterStale.spans.find((s) => s.id === span2)
    ok(staleRes === null && missingParentRes === null, '16c 失效 Run 与不存在父单均返回 null')
    ok(sp1Now?.rejections?.count === 2 && sp2Now?.rejections === undefined && afterStale.records.length === 0,
      '16c 失效 Run 不误记 guard，也不污染新跨度 span2')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 20：跨 Run 重发新建+shadowOf、同 Run 去重+dedupHits、投递身份落账、跨 Run 追问拒、历史恢复仅摘要
  // =========================================================================
  console.log('断言 20：运行语义不变的直接证明：')
  {
    const dir = mkTempDir('p1-20-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    let capturedPromptOnRecovery = ''
    let followUpToolResult = null
    let reviewToolResult = null
    let oldChildIdForCrossRun = ''
    let holdTurn20 = true
    let onTurnReady20 = null
    let releaseTurn20 = null

    const mcpLeader = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ events, turn, mcpEndpoint, prompt }) {
        capturedPromptOnRecovery = prompt
        if (oldChildIdForCrossRun) {
          followUpToolResult = await mcpCall(mcpEndpoint, 'agentdeck_followup_worker', { childTaskId: oldChildIdForCrossRun, prompt: '跨 Run 追问旧单' }, 201)
          reviewToolResult = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '跨 Run 审核' }, 202)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
            events.onTurnEnd({ ok: true, response: 'ok' }, turn)
          })
        } else if (holdTurn20) {
          holdTurn20 = false
          onTurnReady20?.()
          new Promise((r) => { releaseTurn20 = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
            events.onTurnEnd({ ok: true, response: 'ok' }, turn)
          })
        }
        return {
          sessionId: 'sess_p20',
          turnScoped: true,
          async send(content, nextTurn) {
            capturedPromptOnRecovery = content
            if (holdTurn20) {
              holdTurn20 = false
              onTurnReady20?.()
              new Promise((r) => { releaseTurn20 = r }).then(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok2' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'ok2' }, nextTurn)
              })
              return
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok2' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'ok2' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const mcpTeam = [
      { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1'] },
      { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' }
    ]
    const runner = new TaskRunner(store, new Map([['mcpfake', mcpLeader], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => mcpTeam)
    runner.attachTaskCreator(service)

    const parent = service.create({ title: '语义不变证明', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const pReady1 = new Promise((r) => { onTurnReady20 = r })
    runner.enqueue(parent)
    await pReady1
    const run1 = store.get(parent.id).runId
    const span1 = store.get(parent.id).requestSpanId
    const call = { to: 'Alpha', prompt: '独立验证去重与跨Run语义' }

    // 同 Run 首次派单
    const child1 = await runner.spawnDelegateChild(parent.id, call, run1)
    await waitTerminal(store, child1.id)
    const receipt20 = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === child1.dispatchId)
    const expectedDedupeKey = `delegate:${createHash('sha256').update(JSON.stringify([parent.id, receipt20?.deliveryId])).digest('hex')}`
    ok(!!receipt20?.deliveryId && child1.dedupeKey === expectedDedupeKey, '20a 子单持久去重键绑定原投递身份')

    // 同 Run 重发 → 仍去重（返回同一子单 + 记录 dedupHits）
    const child1Dup = await runner.spawnDelegateChild(parent.id, call, run1)
    ok(child1Dup?.id === child1.id, '20b 同 Run 重发仍去重返回同一子单')
    const recAfterDedup = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === child1.dispatchId)
    ok(recAfterDedup?.dedupHits === 1, `20b 同 Run 去重命中记入 dedupHits=1（实际 ${recAfterDedup?.dedupHits}）`)

    releaseTurn20()
    await waitTerminal(store, parent.id)

    // 同一跨度内切到新 Run（非用户续聊，requestSpanId 不变，runId 变了）→ 跨 Run 重发同一派单仍新建第二个子单，且新记录带 shadowOf
    holdTurn20 = true
    const pReady2 = new Promise((r) => { onTurnReady20 = r })
    const pRun2 = runner.followUp(parent.id, '同跨度新 Run（非用户）')
    await pReady2
    const run2 = store.get(parent.id).runId
    ok(run2 !== run1 && store.get(parent.id).requestSpanId === span1, '20c 前置：同一跨度下进入新 Run')
    const child2 = await runner.spawnDelegateChild(parent.id, call, run2)
    await waitTerminal(store, child2.id)
    releaseTurn20()
    await pRun2
    const records20 = store.get(parent.id).dispatchLedger.records
    const rec2 = records20.find((r) => r.dispatchId === child2.dispatchId)
    ok(child2.id !== child1.id && records20.length === 2, '20c 跨 Run 重发同一派单仍新建第二个子单')
    ok(rec2?.shadowOf === child1.dispatchId && rec2?.shadowStateAtAccept === 'linked', `20c 第二条记录带 shadowOf=${rec2?.shadowOf} 与 shadowStateAtAccept=${rec2?.shadowStateAtAccept}`)

    // 跨 Run 旧单追问仍被拒 + 历史未送达恢复仍只给摘要（400 字截取）且无跨 Run 审核权
    const longResult = '长结果正文'.repeat(150) // > 750 字，应被截成 400 字摘要
    store.update(child1.id, { status: 'done', result: longResult, delegateDeliveredAt: undefined })
    oldChildIdForCrossRun = child1.id
    const restartedStore = new TaskStore(dir)
    const runner2 = new TaskRunner(restartedStore, new Map([['mcpfake', mcpLeader], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner2.attachTeam(() => mcpTeam)
    runner2.attachTaskCreator(service)
    const rRec = await runner2.followUp(parent.id, '重启后继续')
    ok(rRec.ok, '20d/e 重启后续聊成功')
    ok(followUpToolResult?.isError === true || followUpToolResult?.payload?.ok === false || String(followUpToolResult?.payload?.error ?? '').includes('不属于本次运行'),
      `20d 跨 Run 旧单追问仍被拒（payload=${JSON.stringify(followUpToolResult?.payload)}）`)
    ok(reviewToolResult?.isError === true || reviewToolResult?.payload?.ok === false || !!reviewToolResult?.payload?.error,
      `20e 历史未送达恢复不授予跨 Run 审核权（payload=${JSON.stringify(reviewToolResult?.payload)}）`)
    ok(capturedPromptOnRecovery.includes(child1.id) && capturedPromptOnRecovery.includes('长结果正文') && !capturedPromptOnRecovery.includes(longResult),
      '20e 历史未送达恢复仍只注入摘要（400 字截取），不注入完整长全文')

    await runner2.shutdown()
    await runner.shutdown()
  }

  // =========================================================================
  // 断言 21：账写入失败（一次性失败 → D1 重试成功；持续失败 → 持久通道拒单，Prompt 旁路照常）
  // §5.5.0 21b：按事件判定注入（领队首个跨度建立后的第一次受理写），失败时打印完整诊断
  // =========================================================================
  console.log('断言 21：持续写入失败仅兼容通道旁路：')
  {
    const runFailureCase = async (mode) => {
      setDispatchAckWindowForTest(50)
      const dir = mkTempDir(`p1-21-${mode}-`)
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const feedbacks = []
      const stderrLines = []
      let ackPayload = null
      const origErr = console.error
      const origWarn = console.warn
      console.error = (...args) => { stderrLines.push(`[error] ${args.map(String).join(' ')}`) }
      console.warn = (...args) => { stderrLines.push(`[warn] ${args.map(String).join(' ')}`) }
      try {
        const leaderBackend = {
          id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: mode === 'legacy' ? 'prompt' : 'mcp',
          async probe() { return { ok: true, detail: 'ok' } },
          async start({ mcpEndpoint, events, turn }) {
            if (mode !== 'legacy') {
              const res = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: `写失败测试-${mode}` }, 210)
              ackPayload = res.payload
            }
            const output = mode === 'legacy' ? '<delegate to="Alpha">写失败测试-legacy</delegate>' : '已派单'
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: output }, turn)
              events.onTurnEnd({ ok: true, response: output }, turn)
            })
            return {
              sessionId: `sess_21_${mode}`,
              turnScoped: true,
              async send(content, nextTurn) {
                feedbacks.push(content)
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: '汇总完成' }, nextTurn)
                  events.onTurnEnd({ ok: true, response: '汇总完成' }, nextTurn)
                })
              },
              async stop() {},
              async close() {}
            }
          }
        }
        const team21 = [
          { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1'] },
          { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' }
        ]
        const runner = new TaskRunner(store, new Map([['mcpfake', leaderBackend], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
        runner.attachTeam(() => team21)
        runner.attachTaskCreator(service)

        const task = service.create({ title: `写失败-${mode}`, prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
        // §5.5.0 21b：按事件判定注入（领队首个跨度已落账后的第一次受理写），不依赖全局调用序号
        const realMutate = store.mutateDispatchLedger.bind(store)
        let injectedOnce = false
        let injectedCount = 0
        store.mutateDispatchLedger = (tid, reducer, expected) => {
          const hasLeaderFirstSpan = tid === task.id && (store.get(task.id)?.dispatchLedger?.spans?.length ?? 0) > 0
          if (hasLeaderFirstSpan) {
            if (mode === 'once' && !injectedOnce) {
              injectedOnce = true
              injectedCount++
              throw new Error('injected one-time ledger failure')
            }
            if (mode !== 'once') {
              injectedCount++
              throw new Error('injected continuous ledger failure')
            }
          }
          return realMutate(tid, reducer, expected)
        }

        runner.enqueue(task)
        const fin = await waitTerminal(store, task.id)
        const children = store.list().filter((c) => c.parentTaskId === task.id)
        const span = store.get(task.id)?.dispatchLedger?.spans?.[0]
        await runner.shutdown()
        return { fin, children, feedbacks, ackPayload, span, stderrLines, injectedCount }
      } finally {
        console.error = origErr
        console.warn = origWarn
      }
    }

    const dump21Diag = (label, res) => {
      console.error(`[DIAG ${label}]`, JSON.stringify({
        fin: res.fin ? { id: res.fin.id, status: res.fin.status, error: res.fin.error, requestSpanId: res.fin.requestSpanId, recordCount: res.fin.dispatchLedger?.records?.length ?? 0 } : null,
        children: res.children.map((c) => ({ id: c.id, status: c.status, error: c.error, dispatchId: c.dispatchId, dispatchHold: c.dispatchHold })),
        ackPayload: res.ackPayload,
        feedbackCount: res.feedbacks.length,
        span: res.span ?? null,
        injectedCount: res.injectedCount,
        stderrTail: res.stderrLines.slice(-10)
      }, null, 2))
    }

    const onceRes = await runFailureCase('once')
    const ok21a1 = onceRes.fin?.status === 'done' && onceRes.children.length === 1 && onceRes.children[0].status === 'done'
    const ok21a2 = onceRes.ackPayload?.accepted === true && onceRes.feedbacks.length === 1
    const ok21a3 = onceRes.span?.degraded === true && onceRes.injectedCount === 1
    const ok21a4 = typeof onceRes.children[0]?.dispatchId === 'string'
      && onceRes.fin?.dispatchLedger?.records?.some((r) => r.dispatchId === onceRes.children[0].dispatchId && r.state === 'linked')
    if (!ok21a1 || !ok21a2 || !ok21a3 || !ok21a4) dump21Diag('21a-once', onceRes)
    ok(ok21a1, '21a 一次性账写失败：派单照常成功且子单跑完')
    ok(ok21a2, '21a 一次性账写失败：不把受理变成拒单、不重复回灌')
    ok(ok21a3, '21a 一次性账写失败：按事件命中注入且跨度标 degraded=true')
    ok(ok21a4, '21a D1 首写失败幂等重试成功：子单落账并关联同一 dispatchId')

    const alwaysRes = await runFailureCase('always')
    const ok21b1 = alwaysRes.fin?.status === 'done' && alwaysRes.children.length === 0
    const ok21b2 = alwaysRes.ackPayload?.accepted === false && alwaysRes.feedbacks.length === 0 && alwaysRes.injectedCount >= 2
    const ok21b3 = !alwaysRes.ackPayload?.deliveryId && !alwaysRes.ackPayload?.dispatchId
    if (!ok21b1 || !ok21b2 || !ok21b3) dump21Diag('21b-always', alwaysRes)
    ok(ok21b1, '21b 持续账写失败：领队照常结束，未创建子单')
    ok(ok21b2, '21b 持续账写失败：不误报受理、不新增等待、不重复回灌')
    ok(ok21b3, '21b 持续账写失败：不发放投递和派单凭证')
    const legacyRes = await runFailureCase('legacy')
    const legacyOk = legacyRes.fin?.status === 'done' && legacyRes.children.length === 1
      && legacyRes.children[0].status === 'done' && !legacyRes.children[0].dispatchId
      && legacyRes.feedbacks.length === 1 && legacyRes.injectedCount >= 2
    if (!legacyOk) dump21Diag('21c-legacy', legacyRes)
    ok(legacyOk, '21c 持续账写失败：Prompt 兼容旁路照常执行和回灌一次，子单无派单身份')
    setDispatchAckWindowForTest(8_000)
  }

  // =========================================================================
  // 断言 22：迟到结果按原始身份归档（跨度 A 受理的建单在跨度 B 开启后完成，记录仍属 A）
  // =========================================================================
  console.log('断言 22：迟到建单结果按原始跨度 A 归档：')
  {
    const dir = mkTempDir('p1-22-')
    const repo = mkTempDir('p1-22-repo-')
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'smoke@example.invalid')
    git('config', 'user.name', 'Smoke')
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n')
    git('add', 'a.txt')
    git('commit', '-qm', 'init')

    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    let onStart22 = null
    const lead22 = makeSimpleBackend('fake', {
      onStart({ events, turn }) {
        onStart22?.()
        return {
          sessionId: 'sess_22',
          turnScoped: true,
          async send(_c, nt) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'spanB-done' }, nt)
              events.onTurnEnd({ ok: true, response: 'spanB-done' }, nt)
            })
          },
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'interrupted' }, turn) },
          async close() {}
        }
      }
    })
    const runner = new TaskRunner(store, new Map([['fake', lead22], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const parent = service.create({ title: '迟到归档', prompt: '需求 A', workdir: repo, backend: 'fake', agentId: 'L1' })
    const pStart22 = new Promise((r) => { onStart22 = r })
    runner.enqueue(parent)
    await pStart22
    await waitFor(() => store.get(parent.id)?.sessionId === 'sess_22', 5_000)
    const spanA = store.get(parent.id).requestSpanId
    const runA = store.get(parent.id).runId

    // 在跨度 A 运行期间发起慢建单（git 建树异步窗口中，立即通过 sendFollowUpNow 开启跨度 B）
    const slowSpawn = runner.spawnDelegateChild(parent.id, { to: 'Alpha', prompt: '跨度 A 慢建单' }, runA)
    const acceptedA = store.get(parent.id).dispatchLedger.records[0]
    ok(acceptedA?.requestSpanId === spanA && acceptedA?.state === 'accepted', '22 前置：跨度 A 受理记录已落盘')

    // 立即打断并开启跨度 B
    const rB = await runner.sendFollowUpNow(parent.id, { content: '开启跨度 B' })
    ok(rB.ok, '22 前置：立即发送开启跨度 B')
    await waitTerminal(store, parent.id)
    const spanB = store.get(parent.id).requestSpanId
    ok(spanB !== spanA, '22 前置：跨度 B 已开启')

    // 等跨度 A 的慢建单结算
    await slowSpawn
    const ledgerAfter = store.get(parent.id).dispatchLedger
    const recA = ledgerAfter.records.find((r) => r.dispatchId === acceptedA.dispatchId)
    const recsInB = ledgerAfter.records.filter((r) => r.requestSpanId === spanB)
    ok(recA?.requestSpanId === spanA && recA?.state !== 'accepted', `22 迟到结算记录仍属跨度 A（requestSpanId=${recA?.requestSpanId}, state=${recA?.state}）`)
    ok(recsInB.length === 0, '22 跨度 B 未被跨度 A 的迟到结果污染')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 23：批次（Prompt 同回合流式提前建出 A + 回合末补建 B 同 batchId；下一逻辑回合 C 不同）
  // =========================================================================
  console.log('断言 23：batchId 以领队逻辑回合为界（不以 takeEarlySpawns 为界）：')
  {
    const dir = mkTempDir('p1-23-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    let turnNo = 0
    const promptLeader = {
      id: 'promptlead', label: 'PromptLead', supportsResume: true, delegationTransport: 'prompt',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ events, turn }) {
        let activeTurn = turn
        const fire = (n) => {
          if (n === 0) {
            // 回合 1：A 流式发出（触发 sniffDelegates 提前建单），B 仅在 delegationText 出现（触发 adoptTurn 回合末补建）
            const tagA = '<delegate to="Alpha">任务A-流式提前建</delegate>'
            const tagB = '<delegate to="Beta">任务B-回合末补建</delegate>'
            events.onEvent({ ts: Date.now(), kind: 'text', text: tagA }, activeTurn)
            events.onEvent({ ts: Date.now(), kind: 'final', text: '首轮派发完成' }, activeTurn)
            events.onTurnEnd({ ok: true, response: '首轮派发完成', delegationText: `${tagA}\n${tagB}` }, activeTurn)
          } else if (n === 1) {
            // 回合 2：新逻辑回合，派发 C
            const tagC = '<delegate to="Alpha">任务C-第二回合</delegate>'
            events.onEvent({ ts: Date.now(), kind: 'text', text: tagC }, activeTurn)
            events.onEvent({ ts: Date.now(), kind: 'final', text: '二轮派发完成' }, activeTurn)
            events.onTurnEnd({ ok: true, response: '二轮派发完成', delegationText: tagC }, activeTurn)
          } else {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '全部完成' }, activeTurn)
            events.onTurnEnd({ ok: true, response: '全部完成' }, activeTurn)
          }
        }
        queueMicrotask(() => fire(turnNo++))
        return {
          sessionId: 'sess_p23',
          turnScoped: true,
          async send(_content, nextTurn) {
            activeTurn = nextTurn
            queueMicrotask(() => fire(turnNo++))
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const team23 = [
      { id: 'L1', name: 'Boss', backend: 'promptlead', role: '领队', systemPrompt: '', subordinates: ['W1', 'W2'] },
      { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' },
      { id: 'W2', name: 'Beta', backend: 'worker', role: '工程师', systemPrompt: '' }
    ]
    const runner = new TaskRunner(store, new Map([['promptlead', promptLeader], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 3, mode: 'yolo', notify: false, delegateMaxRounds: 3 }))
    runner.attachTeam(() => team23)
    runner.attachTaskCreator(service)

    const task = service.create({ title: '批次边界测试', prompt: '做 ABC', workdir: '', backend: 'promptlead', agentId: 'L1' })
    runner.enqueue(task)
    const fin = await waitTerminal(store, task.id)
    const records = fin?.dispatchLedger?.records ?? []
    const recA = records.find((r) => r.promptExcerpt.includes('任务A'))
    const recB = records.find((r) => r.promptExcerpt.includes('任务B'))
    const recC = records.find((r) => r.promptExcerpt.includes('任务C'))

    ok(fin?.status === 'done' && records.length === 3, `23 领队完成且有 3 条受理记录（实际 ${records.length}）`)
    ok(!!recA && !!recB && recA.batchId === recB.batchId && recA.originTurnId === recB.originTurnId && !!recA.originTurnId,
      `23 回合1 流式提前建出 A 与回合末补建 B 共享同一 batchId（${recA?.batchId} === ${recB?.batchId}）与 originTurnId`)
    ok(!!recC && recC.batchId !== recA.batchId && recC.originTurnId !== recA.originTurnId,
      `23 下一逻辑回合 C 获得新 batchId（${recC?.batchId} !== ${recA?.batchId}）与新 originTurnId`)
    ok(recA.channel === 'prompt' && recB.channel === 'prompt' && recC.channel === 'prompt', '23 Prompt 通道标记为 prompt')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 24 & 30：执行尝试（initial / auto_retry / rerun / followup / user_followup；
  //              先于 linked 启动自动补关联；回写不触发接力调度、借调结算、onTaskChanged 或重复 Issue 评论）
  // =========================================================================
  console.log('断言 24 & 30：执行尝试全 kind、先于 linked 启动补关联、纯账更新零副作用：')
  {
    const dir = mkTempDir('p1-24-')
    const store = new TaskStore(dir)
    const issueStore = new IssueStore(dir)
    const service = new TaskService({ store, issueStore })
    let failAttempt2 = false
    const childBackend = makeSimpleBackend('worker', {
      onStart({ events, turn }, n) {
        if (failAttempt2) {
          failAttempt2 = false
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
        } else {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `child-ok#${n}` }, turn)
            events.onTurnEnd({ ok: true, response: `child-ok#${n}` }, turn)
          })
        }
        return { sessionId: `sess_c_${n}`, turnScoped: true, async send(_c, nt) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'child-fu-ok' }, nt)
            events.onTurnEnd({ ok: true, response: 'child-fu-ok' }, nt)
          })
        }, async stop() {}, async close() {} }
      }
    })
    const onTaskChangedIds = []
    const ipcTaskUpdatedIds = []
    const runner = new TaskRunner(
      store,
      new Map([['fake', makeSimpleBackend('fake')], ['worker', childBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 }),
      (t) => { onTaskChangedIds.push(t.id) },
      {
        send(ch, payload) { if (ch === 'task:updated' && payload?.id) ipcTaskUpdatedIds.push(payload.id) },
        notify() {}
      }
    )
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    // 挂一个模拟 borrowService 检查不会因纯账回写被错误结算
    let borrowSettledCalls = 0
    runner.attachBorrowService({
      get: () => ({ status: 'running' }),
      markEditRecordSettled: () => { borrowSettledCalls++ },
      listIssueMembers: () => [],
      usedCountForParent: () => 0,
      cancelForParent: async () => {}
    })

    const parent = service.create({ title: '尝试测试父单', prompt: '主任务', workdir: '', backend: 'fake', agentId: 'L1' })
    runner.enqueue(parent)
    await waitTerminal(store, parent.id)
    // 给终态父单同步一次 Issue 投影，清空 pendingIssueProjections，再挂一个接力后继验证不会被纯账回写唤醒
    issueStore.sync(store.list())
    const parkedSuccessor = service.createHandoffTask({ sourceTaskId: parent.id, issueId: parent.issueId, brief: '待命后继', start: 'parked' })
    // 手动把父单标上 borrow edit 模拟验证纯账更新不会触发 borrow 结算
    store.update(parent.id, { borrow: { borrowId: 'brw_watch', parentTaskId: 'p', mode: 'edit', targetAgentId: 'L1', targetName: 'Boss', grant: 'once' } })
    issueStore.sync(store.list())

    // 24a: 模拟子单在父记录 linked 之前启动（父记录停在 accepted 状态）
    const manualDispatchId = 'dsp_prelink_24'
    store.tryMutateDispatchLedger(parent.id, (ledger) =>
      identityMod.recordDispatchAccepted(ledger, {
        dispatchId: manualDispatchId,
        requestSpanId: store.get(parent.id).requestSpanId,
        batchId: 'bat_prelink',
        originRunId: store.get(parent.id).runId,
        requestKey: 'rk_prelink_24',
        channel: 'mcp',
        to: 'Alpha',
        agentId: 'W1',
        promptDigest: '0123456789abcdef',
        promptExcerpt: '先于 linked 启动的子单',
        acceptedAt: Date.now()
      })
    )
    const preLinkChild = service.createChildTask({
      title: 'Alpha: 先启子单', prompt: '执行', workdir: '', backend: 'worker', agentId: 'W1',
      parentTaskId: parent.id, workerIndex: 1,
      dispatchId: manualDispatchId, requestSpanId: store.get(parent.id).requestSpanId, segmentId: store.get(parent.id).segmentId
    })

    // 记录清零，观测子单启动对父单产生的推送与副作用
    onTaskChangedIds.length = 0
    ipcTaskUpdatedIds.length = 0
    borrowSettledCalls = 0
    const commentsBefore = issueStore.comments(parent.issueId).length

    // 1) 首跑 → initial + 自动补 linked
    runner.enqueue(preLinkChild)
    await waitTerminal(store, preLinkChild.id)
    const runIdInitial = store.get(preLinkChild.id).runId
    const recAfterInit = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === manualDispatchId)
    ok(recAfterInit?.state === 'linked' && recAfterInit?.childTaskId === preLinkChild.id, '24a 子单在父记录 linked 前启动：不影响执行，自动补上 linked 关联')
    ok(recAfterInit?.attempts?.first?.kind === 'initial' && recAfterInit?.attempts?.first?.childRunId === runIdInitial && recAfterInit?.attempts?.counts.initial === 1,
      '24a 首跑记录 kind=initial 且 childRunId 与子单 runId 一致')
    ok(ipcTaskUpdatedIds.includes(parent.id) && !onTaskChangedIds.includes(parent.id),
      '30 & 24 父单纯账回写发出 task:updated 且不触发 onTaskChanged')
    ok(borrowSettledCalls === 0 && store.get(parkedSuccessor.id)?.status === 'queued' && store.get(parkedSuccessor.id)?.parked === true,
      '24 回写不触发借调结算、不唤醒接力调度')
    ok((store.documentForProjection().document.pendingIssueProjections ?? []).every((p) => p.id !== parent.id) && issueStore.comments(parent.issueId).length === commentsBefore,
      '24 回写不向终态父单登记重复 Issue 投影或产生重复 Issue 评论')

    // 2) 手动重跑（带一次 429 触发自动重试 → rerun + auto_retry）
    failAttempt2 = true
    store.update(preLinkChild.id, { status: 'queued', startedAt: undefined, endedAt: undefined, runId: undefined, executionOwner: undefined, sessionId: undefined })
    runner.enqueue(store.get(preLinkChild.id))
    await waitFor(() => store.get(preLinkChild.id)?.status === 'done' && (store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === manualDispatchId)?.attempts?.counts.auto_retry ?? 0) === 1, 10_000)
    const runIdAutoRetry = store.get(preLinkChild.id).runId
    const recAfterRetry = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === manualDispatchId)
    ok(recAfterRetry?.attempts?.counts.rerun === 1 && recAfterRetry?.attempts?.counts.auto_retry === 1,
      `24b 手动重跑(rerun=${recAfterRetry?.attempts?.counts.rerun}) 与自动重试(auto_retry=${recAfterRetry?.attempts?.counts.auto_retry}) 各记一条`)
    ok(recAfterRetry?.attempts?.recent.at(-1)?.kind === 'auto_retry' && recAfterRetry?.attempts?.recent.at(-1)?.childRunId === runIdAutoRetry,
      '24b auto_retry 的 childRunId 与子单当前 runId 一致')

    // 3) 领队追问子单（无 origin）→ followup
    await runner.followUp(preLinkChild.id, '领队补充要求')
    const runIdLeaderFu = store.get(preLinkChild.id).runId
    const recAfterLeaderFu = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === manualDispatchId)
    ok(recAfterLeaderFu?.attempts?.counts.followup === 1 && recAfterLeaderFu?.attempts?.recent.at(-1)?.kind === 'followup' && recAfterLeaderFu?.attempts?.recent.at(-1)?.childRunId === runIdLeaderFu,
      '24c 领队追问子单记录 kind=followup 且 childRunId 一致')

    // 4) 用户直接追问子单（origin: 'user'）→ user_followup
    await runner.followUp(preLinkChild.id, '用户直接追问子单', { origin: 'user' })
    const runIdUserFu = store.get(preLinkChild.id).runId
    const recAfterUserFu = store.get(parent.id).dispatchLedger.records.find((r) => r.dispatchId === manualDispatchId)
    ok(recAfterUserFu?.attempts?.counts.user_followup === 1 && recAfterUserFu?.attempts?.recent.at(-1)?.kind === 'user_followup' && recAfterUserFu?.attempts?.recent.at(-1)?.childRunId === runIdUserFu,
      '24d 用户直接追问子单记录 kind=user_followup 且 childRunId 一致')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 25：只读调查建单计入 investigations，不产生受理记录
  // =========================================================================
  console.log('断言 25：只读调查建单计入 investigations 且无受理记录：')
  {
    const dir = mkTempDir('p1-25-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    let onHoldStart = null
    const ipcUpdates = []
    const onChanged = []
    const leadBackend = makeSimpleBackend('fake', {
      onStart({ events, turn }) {
        onHoldStart?.()
        return { sessionId: 's25', turnScoped: true, async send() {}, async stop() { events.onTurnEnd({ ok: false, response: '', error: 'stopped' }, turn) }, async close() {} }
      }
    })
    const runner = new TaskRunner(
      store,
      new Map([['fake', leadBackend], ['worker', makeSimpleBackend('worker')]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }),
      (t) => onChanged.push(t.id),
      { send(ch, p) { if (ch === 'task:updated' && p?.id) ipcUpdates.push(p.id) }, notify() {} }
    )
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const parent = service.create({ title: '只读调查计数', prompt: 'p', workdir: '', backend: 'fake', agentId: 'L1' })
    const startedP = new Promise((r) => { onHoldStart = r })
    runner.enqueue(parent)
    await startedP
    onChanged.length = 0
    ipcUpdates.length = 0
    const invChild = await runner.spawnInvestigateChild(parent.id, { to: 'Alpha', prompt: '核查配置' })
    const parentNow = store.get(parent.id)
    const span = parentNow.dispatchLedger.spans[0]
    ok(!!invChild && invChild.investigation === true, '25 只读调查子单建出')
    ok(span?.investigations === 1 && parentNow.dispatchLedger.records.length === 0, '25 当前跨度 investigations=1 且无受理记录')
    ok(ipcUpdates.includes(parent.id) && !onChanged.includes(parent.id), '30 调查计数纯账更新只发 task:updated 不触发 onTaskChanged')
    await runner.cancel(parent.id)
    await runner.shutdown()
  }

  // =========================================================================
  // 断言 26：旧任务（无 requestSpanId）作为领队派单：建单照常，子单无 dispatchId，账不出现
  // =========================================================================
  console.log('断言 26：无 requestSpanId 旧任务派单不建账、子单无 dispatchId：')
  {
    const dir = mkTempDir('p1-26-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    const runner = new TaskRunner(store, new Map([['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    const legacyLeader = store.create({ title: '旧领队', prompt: 'p', workdir: '', backend: 'fake', agentId: 'L1' })
    store.update(legacyLeader.id, { status: 'done', runId: 'run_legacy_26', endedAt: Date.now() })
    const child = await runner.spawnDelegateChild(legacyLeader.id, { to: 'Alpha', prompt: '旧领队派单' }, 'run_legacy_26')
    await waitTerminal(store, child.id)
    ok(!!child && store.get(child.id)?.status === 'done', '26 旧任务领队建单与执行照常成功')
    const oldDedupeKey = `delegate:${createHash('sha256').update(JSON.stringify([legacyLeader.id, 'run_legacy_26', 'Alpha', '旧领队派单'])).digest('hex')}`
    ok(child.dedupeKey === oldDedupeKey, '26 兼容旁路去重键与旧公式逐字节一致')
    ok(child.dispatchId === undefined && child.requestSpanId === undefined, '26 子单无 dispatchId 且无 requestSpanId')
    ok(store.get(legacyLeader.id)?.dispatchLedger === undefined, '26 旧领队 Task 不生成 dispatchLedger')
    await runner.shutdown()
  }

  // =========================================================================
  // 断言 27：办公室与会议会话启动、续聊都不盖戳、不建账
  // =========================================================================
  console.log('断言 27：办公室与会议会话均不盖戳、不建账：')
  {
    const dir = mkTempDir('p1-27-')
    const store = new TaskStore(dir)
    const runner = new TaskRunner(store, new Map([['fake', makeSimpleBackend('fake')]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => LEADER_TEAM)

    const officeTask = store.create({ title: '办公室', prompt: '聊一聊', workdir: '', backend: 'fake', agentId: 'L1', officeAgentId: 'L1', suppressIssue: true })
    runner.enqueue(officeTask)
    await waitTerminal(store, officeTask.id)
    await runner.followUp(officeTask.id, '办公室续聊', { origin: 'user' })
    const officeAfter = store.get(officeTask.id)
    const officeUserEvents = store.readEvents(officeTask.id).filter((e) => e.kind === 'user')
    ok(officeAfter.requestSpanId === undefined && officeAfter.segmentId === undefined && officeAfter.dispatchLedger === undefined, '27a 办公室会话无 requestSpanId / segmentId / dispatchLedger')
    ok(officeUserEvents.length === 2 && officeUserEvents.every((e) => e.data === undefined), '27a 办公室会话首跑与续聊 user 事件均不带 data')

    const meetingTask = store.create({ title: '会议成员', prompt: '讨论议题', workdir: '', backend: 'fake', agentId: 'L1', meetingId: 'mtg_27', meetingTaskRole: 'member', suppressIssue: true })
    runner.enqueue(meetingTask)
    await waitTerminal(store, meetingTask.id)
    await runner.followUp(meetingTask.id, '会议续聊', { origin: 'user' })
    const meetingAfter = store.get(meetingTask.id)
    const meetingUserEvents = store.readEvents(meetingTask.id).filter((e) => e.kind === 'user')
    ok(meetingAfter.requestSpanId === undefined && meetingAfter.segmentId === undefined && meetingAfter.dispatchLedger === undefined, '27b 会议会话无 requestSpanId / segmentId / dispatchLedger')
    ok(meetingUserEvents.length === 2 && meetingUserEvents.every((e) => e.data === undefined), '27b 会议会话首跑与续聊 user 事件均不带 data')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 28 & 绑定端口（recordRound / recordDispatchFact / reviewStatus meta 透传）
  // =========================================================================
  console.log('断言 28：审核路径 meta 透传、无身份子单不带 meta、recordRound & recordDispatchFact 绑定：')
  {
    const dir = mkTempDir('p1-28-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    const reviewCalls = []
    const onTaskChangedIds = []
    const ipcTaskUpdatedIds = []
    let roundStep = 0
    let capturedEndpoint = null
    let bindingCaptured = null
    let bindingIpcUpdatedAfterFact = false
    let bindingOnChangedAfterFact = true

    const mcpLeader = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        capturedEndpoint = mcpEndpoint
        const dRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '实现审核透传功能' }, 281)
        ok(dRes.payload?.accepted === true, '28a MCP 派单受理')
        // 无 dispatchDecision 的普通 record_round：验证协议动作事件逐字段无 undefined
        await mcpCall(mcpEndpoint, 'agentdeck_record_round', { outcome: 'action', reason: '已派单推进' }, 282)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派单' }, turn)
          events.onTurnEnd({ ok: true, response: '已派单' }, turn)
        })
        return {
          sessionId: 'sess_28',
          turnScoped: true,
          async send(_content, nextTurn) {
            roundStep++
            if (roundStep === 1) {
              // 第一次审核 fail + 发起追问
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '补单测' }, 283)
              const childId = store.list().find((t) => t.parentTaskId === leaderTask.id)?.id
              await mcpCall(mcpEndpoint, 'agentdeck_followup_worker', { childTaskId: childId, prompt: '补齐边界单测' }, 284)
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '已退回追问' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '已退回追问' }, nextTurn)
              })
            } else {
              // 第二次审核 pass
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 2, verdict: 'pass', note: '通过' }, 285)
              // 直接验证 runner 的 MCP 绑定实现：recordDispatchFact 与带 dispatchDecision 的 recordRound（1C 未合入前独立验证绑定端口）
              bindingCaptured = runner.mcpServer?.runsByToken?.get(capturedEndpoint.token)?.binding ?? null
              if (bindingCaptured) {
                onTaskChangedIds.length = 0
                ipcTaskUpdatedIds.length = 0
                bindingCaptured.recordDispatchFact?.({ kind: 'dispatch_rejected', code: 'budget', reason: '委派额度耗尽' })
                bindingCaptured.recordRound({ outcome: 'no_action', reason: '全部验收通过', dispatchDecision: 'self', dispatchReason: '余下仅改一行文案' })
                bindingIpcUpdatedAfterFact = ipcTaskUpdatedIds.includes(leaderTask.id)
                bindingOnChangedAfterFact = onTaskChangedIds.includes(leaderTask.id)
              }
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '完成' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '完成' }, nextTurn)
              })
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const team28 = [
      { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1'] },
      { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' }
    ]
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', mcpLeader], ['worker', makeSimpleBackend('worker')]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, delegateMaxRounds: 4 }),
      (t) => onTaskChangedIds.push(t.id),
      { send(ch, p) { if (ch === 'task:updated' && p?.id) ipcTaskUpdatedIds.push(p.id) }, notify() {} }
    )
    runner.attachTeam(() => team28)
    runner.attachTaskCreator(service)
    runner.attachIssueOps({
      reviewStatus(...args) {
        reviewCalls.push({ argc: args.length, childId: args[0], verdict: args[1], note: args[2], meta: args[3] })
      }
    })

    const leaderTask = service.create({ title: '审核透传', prompt: '完成功能', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leaderTask)
    const fin = await waitTerminal(store, leaderTask.id)
    const child = store.list().find((t) => t.parentTaskId === leaderTask.id)
    const rec = fin?.dispatchLedger?.records?.[0]
    const span = fin?.dispatchLedger?.spans?.[0]

    ok(fin?.status === 'done' && reviewCalls.length === 2, `28a 领队完成并产生 2 次审核调用（实际 ${reviewCalls.length}）`)
    const rev1 = reviewCalls[0]
    const rev2 = reviewCalls[1]
    ok(
      rev1.argc === 4
      && rev1.verdict === 'fail'
      && rev1.meta?.dispatchId === child.dispatchId
      && rev1.meta?.requestSpanId === rec.requestSpanId
      && rev1.meta?.batchId === rec.batchId
      && typeof rev1.meta?.childRunId === 'string' && rev1.meta.childRunId.length > 0
      && rev1.meta?.deliveryVersion === `run:${rev1.meta.childRunId}`
      && rev1.meta?.followUpCount === 0,
      `28a 首次 fail 审核带出完整 meta（followUpCount=${rev1.meta?.followUpCount}, deliveryVersion=${rev1.meta?.deliveryVersion}）`
    )
    ok(
      rev2.argc === 4
      && rev2.verdict === 'pass'
      && rev2.meta?.dispatchId === child.dispatchId
      && rev2.meta?.childRunId !== rev1.meta?.childRunId
      && rev2.meta?.deliveryVersion === `run:${rev2.meta.childRunId}`
      && rev2.meta?.followUpCount === 1,
      `28a 追问后 pass 审核带出新 childRunId/deliveryVersion 与 followUpCount=1（实际 ${rev2.meta?.followUpCount}）`
    )

    // 验证 recordDispatchFact 与 recordRound 绑定 + 纯账更新不触发 onTaskChanged
    ok(!!bindingCaptured, '28b 成功拿到 MCP 绑定对象（验证 recordDispatchFact 与 recordRound）')
    ok(span?.rejections?.byCode?.budget === 1 && span?.rejections?.last?.reason === '委派额度耗尽', '28b MCP recordDispatchFact 正确写入 budget 拒绝')
    ok(span?.decision?.value === 'self' && span?.decision?.reason === '余下仅改一行文案', '28b recordRound 带 dispatchDecision 正确写入跨度 decision')
    ok(bindingIpcUpdatedAfterFact && !bindingOnChangedAfterFact, '30 MCP recordDispatchFact / recordRound 纯账更新只发 task:updated 不触发 onTaskChanged')
    const roundActions = store.readEvents(leaderTask.id).map((e) => extractProtocolAction(e)).filter((a) => a?.kind === 'round')
    ok(roundActions.length === 2, `28b 共记录 2 条 round 协议动作（实际 ${roundActions.length}）`)
    ok(!('dispatchDecision' in roundActions[0]) && !('dispatchReason' in roundActions[0]), '28b 不带新字段的 round 动作事件不引入 undefined 属性')
    ok(roundActions[1]?.dispatchDecision === 'self' && roundActions[1]?.dispatchReason === '余下仅改一行文案', '28b 带新字段的 round 动作事件透传 dispatchDecision 与 dispatchReason')

    // 28e: taskType 透传验证（父单账记录带 taskType 时 reviewStatus meta 带出 taskType）
    store.tryMutateDispatchLedger(leaderTask.id, (ledger) => ({
      ...ledger,
      records: ledger.records.map((r) => (r.dispatchId === child.dispatchId ? { ...r, taskType: 'feature' } : r))
    }))
    runner.applyChildReview(child.id, 'pass', '验证 taskType 透传')
    const revTaskType = reviewCalls.at(-1)
    ok(revTaskType?.meta?.taskType === 'feature' && revTaskType?.meta?.followUpCount === 1, '28e 审核 meta 正确透传 taskType 与 followUpCount')

    // 28c: 无身份子单（无 dispatchId）审核不传第四参 meta
    const legacyChild = store.create({ title: '旧子单', prompt: 'p', workdir: '', backend: 'worker', parentTaskId: leaderTask.id })
    store.update(legacyChild.id, { status: 'done', runId: 'run_leg_child', endedAt: Date.now() })
    runner.applyChildReview(legacyChild.id, 'pass', '旧单通过')
    const revLegacy = reviewCalls.at(-1)
    ok(revLegacy?.childId === legacyChild.id && revLegacy?.argc === 3 && revLegacy?.meta === undefined,
      `28c 无 dispatchId 子单调用 reviewStatus 不传第四参 meta（argc=${revLegacy?.argc}）`)

    // 28d: 带 childExpected.runId 优先取版本期望的 runId，而不是子单最新 runId
    runner.applyChildReview(child.id, 'pass', '指定期望版本', { runId: 'run_expected_snap' })
    const revExpected = reviewCalls.at(-1)
    ok(revExpected?.meta?.childRunId === 'run_expected_snap' && revExpected?.meta?.deliveryVersion === 'run:run_expected_snap',
      '28d childRunId 优先取审核版本期望中的 runId')

    void capturedEndpoint
    await runner.shutdown()
  }

  // =========================================================================
  // P-1 遗留修复：接力/转接后继首跑跨度规则（断言 a、b、c、d）
  // =========================================================================
  console.log('P-1 遗留修复：来源无跨度的接力/转接后继首跑开新跨度、有跨度接力沿用、无跨度父单子任务无戳：')
  {
    const dir = mkTempDir('p1-legacy-relay-')
    const store = new TaskStore(dir)
    const issueStore = new IssueStore(dir)
    const service = new TaskService({ store, issueStore })
    const runner = new TaskRunner(
      store,
      new Map([['fake', makeSimpleBackend('fake')], ['worker', makeSimpleBackend('worker')]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false })
    )
    runner.attachTeam(() => LEADER_TEAM)
    runner.attachTaskCreator(service)

    // a. 来源任务没有 requestSpanId 的接力后继（createHandoffTask 建出）首次启动
    const legacyRelaySource = store.create({
      title: '升级前无跨度源任务',
      prompt: '旧需求',
      workdir: '',
      backend: 'fake',
      agentId: 'L1',
      issueId: 'iss_p1_fix_a'
    })
    store.update(legacyRelaySource.id, { status: 'done', runId: 'run_legacy_a', endedAt: Date.now() })
    ok(legacyRelaySource.requestSpanId === undefined, 'a 前置：来源任务无 requestSpanId')
    const handoffFromLegacy = service.createHandoffTask({
      sourceTaskId: legacyRelaySource.id,
      issueId: 'iss_p1_fix_a',
      brief: '阶段二：接力无跨度旧任务',
      start: 'auto'
    })
    ok(
      !!handoffFromLegacy
      && handoffFromLegacy.continuesFrom === legacyRelaySource.id
      && handoffFromLegacy.parentTaskId === undefined
      && handoffFromLegacy.requestSpanId === undefined,
      'a 前置：createHandoffTask 建出的后继带 continuesFrom 且创建期无 requestSpanId'
    )
    runner.enqueue(handoffFromLegacy)
    const finA = await waitTerminal(store, handoffFromLegacy.id)
    const userEvA = store.readEvents(handoffFromLegacy.id).find((e) => e.kind === 'user')
    const stampA = extractRequestSpanStamp(userEvA)
    const spanA = finA?.dispatchLedger?.spans?.[0]
    ok(finA?.status === 'done', 'a 来源无跨度接力后继首跑完成')
    ok(typeof finA?.requestSpanId === 'string' && finA.requestSpanId.startsWith('rsp_'), 'a 首跑生成新的 requestSpanId')
    ok(finA?.segmentId === deriveSegmentId(handoffFromLegacy.id), 'a 首跑使用自身的 segmentId')
    ok(stampA?.id === finA?.requestSpanId && stampA?.opened === true && stampA?.leaderCapable === true, 'a 首条 user 事件带 opened+leaderCapable 戳')
    ok(
      finA?.dispatchLedger?.spans?.length === 1
      && spanA?.id === finA?.requestSpanId
      && spanA?.segmentId === finA?.segmentId
      && spanA?.origin === 'create'
      && spanA?.leaderCapable === true,
      'a 账里有 origin=create 的跨度'
    )

    // b. 来源任务有 requestSpanId 的接力后继首次启动：沿用来源跨度，user 事件不带 opened，账里 origin='inherited'
    const stampedSource = service.create({
      title: '带跨度源任务',
      prompt: '有跨度的首棒',
      workdir: '',
      backend: 'fake',
      agentId: 'L1'
    })
    runner.enqueue(stampedSource)
    const stampedSourceFin = await waitTerminal(store, stampedSource.id)
    const sourceSpanId = stampedSourceFin?.requestSpanId
    ok(typeof sourceSpanId === 'string' && sourceSpanId.startsWith('rsp_'), 'b 前置：来源任务已有 requestSpanId')
    const handoffFromStamped = service.createHandoffTask({
      sourceTaskId: stampedSource.id,
      issueId: stampedSource.issueId,
      brief: '阶段二：继承来源跨度',
      start: 'auto'
    })
    ok(
      !!handoffFromStamped
      && handoffFromStamped.requestSpanId === sourceSpanId
      && handoffFromStamped.segmentId === deriveSegmentId(handoffFromStamped.id),
      'b 前置：接力后继创建期已继承来源 requestSpanId 与自身 segmentId'
    )
    runner.enqueue(handoffFromStamped)
    const finB = await waitTerminal(store, handoffFromStamped.id)
    const userEvB = store.readEvents(handoffFromStamped.id).find((e) => e.kind === 'user')
    const stampB = extractRequestSpanStamp(userEvB)
    const spanB = finB?.dispatchLedger?.spans?.[0]
    ok(
      finB?.status === 'done'
      && finB?.requestSpanId === sourceSpanId
      && finB?.segmentId === deriveSegmentId(handoffFromStamped.id)
      && finB?.segmentId !== stampedSourceFin?.segmentId,
      'b 首跑沿用来源 requestSpanId 且保持自身 segmentId'
    )
    ok(stampB?.id === sourceSpanId && stampB?.opened === undefined && stampB?.leaderCapable === true, 'b 首条 user 事件沿用来源跨度且不带 opened')
    ok(
      finB?.dispatchLedger?.spans?.length === 1
      && spanB?.id === sourceSpanId
      && spanB?.segmentId === finB?.segmentId
      && spanB?.origin === 'inherited'
      && spanB?.leaderCapable === true,
      'b 账里为 origin=inherited 的跨度'
    )

    // c. 来源没有跨度的跨队长转接后继首次启动：同 a
    const legacyTransferSource = store.create({
      title: '升级前无跨度转接源',
      prompt: '旧转接源任务',
      workdir: '',
      backend: 'fake',
      agentId: 'SOLO',
      issueId: 'iss_p1_fix_c'
    })
    store.update(legacyTransferSource.id, { status: 'done', runId: 'run_legacy_c', endedAt: Date.now() })
    const transferRes = transferMod.resolveTransferTask(store, {
      sourceTaskId: legacyTransferSource.id,
      issueId: 'iss_p1_fix_c',
      expectedRunId: 'run_legacy_c',
      title: '跨队长转接后继',
      prompt: '承接无跨度旧任务',
      workdir: '',
      agentId: 'L1',
      backend: 'fake',
      handoff: '交接摘要',
      transfer: {
        fromTaskId: legacyTransferSource.id,
        fromAgentId: 'SOLO',
        toAgentId: 'L1',
        fromBackend: 'fake',
        toBackend: 'fake',
        transferredAt: Date.now()
      }
    })
    ok(
      transferRes.ok === true
      && transferRes.task.continuesFrom === legacyTransferSource.id
      && transferRes.task.parentTaskId === undefined
      && transferRes.task.requestSpanId === undefined,
      'c 前置：resolveTransferTask 建出的转接后继带 continuesFrom 且创建期无 requestSpanId'
    )
    runner.enqueue(transferRes.task)
    const finC = await waitTerminal(store, transferRes.task.id)
    const userEvC = store.readEvents(transferRes.task.id).find((e) => e.kind === 'user')
    const stampC = extractRequestSpanStamp(userEvC)
    const spanC = finC?.dispatchLedger?.spans?.[0]
    ok(finC?.status === 'done', 'c 来源无跨度转接后继首跑完成')
    ok(typeof finC?.requestSpanId === 'string' && finC.requestSpanId.startsWith('rsp_'), 'c 首跑生成新的 requestSpanId')
    ok(finC?.segmentId === deriveSegmentId(transferRes.task.id), 'c 首跑使用自身的 segmentId')
    ok(stampC?.id === finC?.requestSpanId && stampC?.opened === true && stampC?.leaderCapable === true, 'c 首条 user 事件带 opened+leaderCapable 戳')
    ok(
      finC?.dispatchLedger?.spans?.length === 1
      && spanC?.id === finC?.requestSpanId
      && spanC?.segmentId === finC?.segmentId
      && spanC?.origin === 'create'
      && spanC?.leaderCapable === true,
      'c 账里有 origin=create 的跨度'
    )

    // d. 父单没有跨度的子任务首次启动：仍然无戳、无账
    const legacyParent = store.create({
      title: '升级前无跨度父单',
      prompt: '旧父单',
      workdir: '',
      backend: 'fake',
      agentId: 'L1'
    })
    store.update(legacyParent.id, { status: 'done', runId: 'run_legacy_d', endedAt: Date.now() })
    const legacyChild = service.createChildTask({
      title: '无跨度父单子任务',
      prompt: '执行子任务',
      workdir: '',
      backend: 'worker',
      agentId: 'W1',
      parentTaskId: legacyParent.id,
      workerIndex: 1
    })
    ok(
      legacyChild.parentTaskId === legacyParent.id
      && legacyChild.requestSpanId === undefined
      && legacyChild.segmentId === undefined,
      'd 前置：无跨度父单的子任务创建期无 requestSpanId 与 segmentId'
    )
    runner.enqueue(legacyChild)
    const finD = await waitTerminal(store, legacyChild.id)
    const userEvD = store.readEvents(legacyChild.id).find((e) => e.kind === 'user')
    ok(finD?.status === 'done', 'd 无跨度父单的子任务首跑完成')
    ok(
      finD?.requestSpanId === undefined
      && finD?.segmentId === undefined
      && finD?.dispatchLedger === undefined,
      'd 子任务首跑后仍无 requestSpanId / segmentId / dispatchLedger'
    )
    ok(!!userEvD && userEvD.data === undefined && extractRequestSpanStamp(userEvD) === null, 'd 子任务首条 user 事件仍无跨度戳')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 29（P-2 §5.5.0 21b 加固）：dispatchWorker .catch 异常隔离 + guardedNote 写失败不阻断子单入队
  // =========================================================================
  console.log('断言 29（§5.5.0 21b 加固）：dispatchWorker .catch 异常隔离与 guardedNote 失败不阻断入队：')
  {
    const dir = mkTempDir('p2-29-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      // 29a: spawnDelegateChild 抛错且 recordDelegateRejection 同时抛错 → 隔离异常、无未捕获拒绝、领队正常收尾
      let toolRes29a = null
      const lead29a = {
        id: 'mcp29a', label: 'Mcp29a', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          toolRes29a = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '触发双异常隔离' }, 2901)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '29a-done' }, turn)
            events.onTurnEnd({ ok: true, response: '29a-done' }, turn)
          })
          return { sessionId: 'sess_29a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }
      const team29 = [
        { id: 'L1', name: 'Boss', backend: 'mcp29a', role: '领队', systemPrompt: '', subordinates: ['W1'] },
        { id: 'L2', name: 'Boss2', backend: 'mcp29b', role: '领队', systemPrompt: '', subordinates: ['W1'] },
        { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' }
      ]
      const runner29a = new TaskRunner(store, new Map([['mcp29a', lead29a], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
      runner29a.attachTeam(() => team29)
      runner29a.attachTaskCreator(service)
      runner29a.spawnDelegateChild = async () => { throw new Error('injected spawn failure 29a') }
      runner29a.recordDelegateRejection = () => { throw new Error('injected recordDelegateRejection failure 29a') }
      const t29a = service.create({ title: '29a 双异常隔离', prompt: 'p', workdir: '', backend: 'mcp29a', agentId: 'L1' })
      runner29a.enqueue(t29a)
      const fin29a = await waitTerminal(store, t29a.id)
      await sleep(30)
      ok(fin29a?.status === 'done', '29a dispatchWorker .catch 双异常隔离后领队正常完成')
      ok(toolRes29a?.isError === true || toolRes29a?.payload?.ok === false, `29a 派单回执降级为可行动失败而非挂死（payload=${JSON.stringify(toolRes29a?.payload)}）`)
      ok(unhandled.length === 0, `29a 无 unhandledRejection 泄漏（实际 ${unhandled.length}）`)
      await runner29a.shutdown()

      // 29b: 子单已落盘翻面后 guardedNote 抛错 → 不阻断 enqueue，子单照常执行至 done，领队正常回灌完成
      const dir29b = mkTempDir('p2-29b-')
      const store29b = new TaskStore(dir29b)
      const service29b = new TaskService({ store: store29b })
      const feedbacks29b = []
      const lead29b = {
        id: 'mcp29b', label: 'Mcp29b', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '测试 guardedNote 抛错不卡 queued' }, 2902)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '已派单' }, turn)
            events.onTurnEnd({ ok: true, response: '已派单' }, turn)
          })
          return {
            sessionId: 'sess_29b',
            turnScoped: true,
            async send(content, nextTurn) {
              feedbacks29b.push(content)
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '29b-done' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '29b-done' }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
      }
      const runner29b = new TaskRunner(store29b, new Map([['mcp29b', lead29b], ['worker', makeSimpleBackend('worker')]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
      runner29b.attachTeam(() => team29)
      runner29b.attachTaskCreator(service29b)

      const t29b = service29b.create({ title: '29b guardedNote 隔离', prompt: 'p', workdir: '', backend: 'mcp29b', agentId: 'L2' })
      const realAppend = store29b.appendEvent.bind(store29b)
      let noteInjected = false
      store29b.appendEvent = (tid, ev, expected) => {
        if (tid === t29b.id && ev?.kind === 'status' && typeof ev.text === 'string' && ev.text.startsWith('⚡ 已接单：')) {
          noteInjected = true
          throw new Error('injected post-persist guardedNote failure')
        }
        return realAppend(tid, ev, expected)
      }
      runner29b.enqueue(t29b)
      const fin29b = await waitTerminal(store29b, t29b.id)
      const children29b = store29b.list().filter((c) => c.parentTaskId === t29b.id)
      ok(noteInjected === true, '29b 已触发子单翻面后 guardedNote 写失败注入')
      ok(children29b.length === 1 && children29b[0].status === 'done', `29b 子单未被卡在 queued，顺利执行完成（status=${children29b[0]?.status}）`)
      ok(fin29b?.status === 'done' && feedbacks29b.length === 1, `29b 领队收到唯一回灌并完成（status=${fin29b?.status}, feedbacks=${feedbacks29b.length}）`)
      await runner29b.shutdown()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }
} finally {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  fs.rmSync(bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

if (failed > 0) {
  console.error(`\n❌ DISPATCH RUNTIME SMOKE FAILED (${failed} failures)`)
  process.exit(1)
}
console.log('\n✅ DISPATCH RUNTIME SMOKE PASSED')
process.exit(0)
