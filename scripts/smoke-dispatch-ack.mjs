// 派单快答冒烟（纯本地、不调外部模型 API）。
// 背景：agentdeck_dispatch_worker 过去同步等「worktree 建树 + 领队基线回放 + 建单」全部完成才回包；
// 超大仓冷建树数分钟，必撞 MCP 客户端超时——领队拿到超时报错后误判失败并收场，子单建出来时
// 领队已不归属而被撤销（现场只剩一棵建好的 worktree）。
// 覆盖：
//   1. raceDispatchAck：窗口内原样返回（子单 / 具名拒单 null）、超窗返回 undefined、异常原样抛、测试注入窗口生效；
//   2. 台账在途登记：回合末收编（takeEarlySpawns）等在途建单结算后才收编，建单异常不炸收编；
//   3. 端到端（真实 TaskRunner + MCP HTTP 服务）：慢建单先回「已受理·建单中」（不带 childTaskId），
//      领队随即结束回合，子单仍被建出、等终态并回灌报告；同键重复调用不重复建单；
//   4. 端到端：慢建单在超窗后异常 → 具名拒单在回合末回灌给领队（不静默丢单）。
// 运行：node scripts/smoke-dispatch-ack.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-dispatch-ack')
fs.mkdirSync(bundleDir, { recursive: true })
const slowRepositoryProbe = {
  name: 'slow-dispatch-probe',
  setup(builder) {
    builder.onLoad({ filter: /git-probe-cache\.ts$/ }, ({ path: file }) => {
      const source = fs.readFileSync(file, 'utf8')
      const anchor = 'export async function gitRepositoryProbe(dir: string): Promise<GitRepositoryProbeResult> {'
      if (!source.includes(anchor)) throw new Error('missing repository probe injection point')
      return {
        loader: 'ts',
        contents: source.replace(anchor, `${anchor}\n  const override = await (globalThis as any).__dispatchAckProbe?.(dir)\n  if (override) return override`)
      }
    })
  }
}
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    plugins: [slowRepositoryProbe],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

// 注意：runner.cjs 自带一份 dispatch-ack 模块副本——端到端用例必须用 runner 导出的注入函数，
// 单元用例才用 ack.cjs 那一份；两份互不相通。
const [{ TaskStore }, runnerMod, { DelegateLedger }, ackMod] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/execution/delegate-ledger.ts', 'ledger.cjs'),
  bundle('src/main/execution/dispatch-ack.ts', 'ack.cjs')
])
const { TaskRunner, setDispatchAckWindowForTest } = runnerMod

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForStatus(store, taskId, statuses, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(30)
  }
  throw new Error(`timeout waiting for ${taskId} to reach ${statuses.join('/')}, current=${store.get(taskId)?.status}`)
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

async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { httpStatus: res.status, isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

// ================= 1. 快答竞速纯函数 =================
console.log('1. 快答竞速纯函数：')
{
  check(ackMod.DISPATCH_ACK_WINDOW_MS === 8_000, '生产快答窗口 8 秒（常规仓库建单都在窗口内，回包形态不变）')
  check(await ackMod.raceDispatchAck(Promise.resolve('child'), 50) === 'child', '窗口内建完：子单原样返回')
  check(await ackMod.raceDispatchAck(Promise.resolve(null), 50) === null, '窗口内具名拒单：null 原样返回（拒因由工具结果带回）')
  const t0 = Date.now()
  const slow = await ackMod.raceDispatchAck(new Promise((r) => setTimeout(() => r('late'), 150)), 30)
  check(slow === undefined && Date.now() - t0 < 150, `超窗未决：按窗口时限返回 undefined，不等建单完成（耗时 ${Date.now() - t0}ms）`)
  let thrown = ''
  try { await ackMod.raceDispatchAck(Promise.reject(new Error('disk full')), 50) } catch (error) { thrown = error.message }
  check(thrown === 'disk full', '建单异常：原样抛出（语义不变）')
  ackMod.setDispatchAckWindowForTest(20)
  check(await ackMod.raceDispatchAck(new Promise((r) => setTimeout(r, 100))) === undefined, '测试注入的窗口生效（缺省窗口取注入值）')
  ackMod.setDispatchAckWindowForTest(ackMod.DISPATCH_ACK_WINDOW_MS)
}

// ================= 2. 台账在途登记 =================
console.log('2. 台账在途登记：')
{
  const ledger = new DelegateLedger({
    taskOf: () => undefined,
    updateIf: () => undefined,
    claimOf: () => ({ runId: 'run1' }),
    note() {},
    cancelTask() {},
    pushTask() {},
    spawnDelegateChild: async () => null,
    listChildTasks: () => []
  })
  let release = () => {}
  const settled = new Promise((resolve) => { release = resolve }).then(() => {
    ledger.recordExternalSpawn('t1', { to: 'W', prompt: 'p' }, 'child1')
    return 'child1'
  })
  ledger.trackPendingExternalSpawn('t1', settled)
  let taken = false
  const taking = ledger.takeEarlySpawns('t1', 'run1').then((result) => { taken = true; return result })
  await wait(40)
  check(!taken, '在途建单未结算：回合末收编一直等（领队回合先结束也不丢单）')
  release()
  const result = await taking
  check(result.entries.length === 1 && result.entries[0].childId === 'child1', '结算后收编到这张单（并入等待终态与回灌）')
  ledger.trackPendingExternalSpawn('t1', Promise.reject(new Error('boom')))
  const again = await ledger.takeEarlySpawns('t1', 'run1')
  check(again.entries.length === 0, '在途建单异常不会炸掉收编（拒因走具名拒单通道，不靠异常传播）')
}

// ================= 3/4. 端到端：真实 TaskRunner + MCP HTTP =================
const ACK_MS = 300
const SLOW_MS = 900
const workerBackend = {
  id: 'workerfake',
  label: 'WorkerFake',
  supportsResume: true,
  async probe() { return { ok: true, detail: 'workerfake' } },
  async start({ events, turn }) {
    queueMicrotask(() => {
      events.onEvent({ ts: Date.now(), kind: 'final', text: '慢建单的子单报告：全部完成' }, turn)
      events.onTurnEnd({ ok: true, response: '慢建单的子单报告：全部完成' }, turn)
    })
    return { sessionId: 'sess_w', turnScoped: true, async send() {}, async stop() {}, async close() {} }
  }
}
const buildTeam = () => [
  { id: 'ag_lead', name: 'Lead', backend: 'mcpfake', role: '领队', systemPrompt: '你是领队。', subordinates: ['ag_w1'] },
  { id: 'ag_w1', name: 'Worker1', backend: 'workerfake', role: '开发工程师', note: '主攻后端' }
]
/** 领队假后端：首回合经 MCP 派单后立刻结束回合（模拟真实领队拿到回包就收场）；回灌回合记录收到的内容 */
const buildLeaderBackend = (captured) => ({
  id: 'mcpfake',
  label: 'McpFake',
  supportsResume: true,
  systemPromptMode: 'native',
  delegationTransport: 'mcp',
  async probe() { return { ok: true, detail: 'mcpfake' } },
  async start({ mcpEndpoint, events, turn }) {
    const list = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    captured.dispatchDesc = list.json.result.tools.find((tool) => tool.name === 'agentdeck_dispatch_worker')?.description ?? ''
    const t0 = Date.now()
    captured.first = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker1', prompt: '大仓慢建单' }, 3)
    captured.firstMs = Date.now() - t0
    captured.dup = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker1', prompt: '大仓慢建单' }, 4)
    const text = '派单已提交，结束回合'
    queueMicrotask(() => {
      events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
      events.onTurnEnd({ ok: true, response: text }, turn)
    })
    return {
      sessionId: 'sess_lead',
      turnScoped: true,
      async send(content, nextTurn) {
        captured.feedbacks.push(content)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '收到' }, nextTurn)
          events.onTurnEnd({ ok: true, response: '收到' }, nextTurn)
        })
      },
      async stop() {},
      async close() {}
    }
  }
})

async function runSlowDispatch(label, afterAcceptance) {
  setDispatchAckWindowForTest(ACK_MS)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dispatch-ack-'))
  const store = new TaskStore(tmpDir)
  const captured = { first: null, firstMs: 0, dup: null, feedbacks: [], dispatchDesc: '' }
  const runner = new TaskRunner(
    store,
    new Map([['mcpfake', buildLeaderBackend(captured)], ['workerfake', workerBackend]]),
    () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, delegateMaxRounds: 2 })
  )
  runner.attachTeam(buildTeam)
  globalThis.__dispatchAckProbe = async (dir) => {
    if (dir !== tmpDir) return
    await afterAcceptance()
    return { status: 'not-repo' }
  }
  try {
    const leaderTask = store.create({ title: label, prompt: '完成模块', workdir: tmpDir, backend: 'mcpfake', agentId: 'ag_lead', issueId: `iss_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` })
    runner.enqueue(leaderTask)
    const finished = await waitForStatus(store, leaderTask.id, ['done', 'failed'])
    const children = store.list().filter((task) => task.parentTaskId === leaderTask.id)
    const events = store.readEvents(leaderTask.id)
    return { captured, finished, children, events }
  } finally {
    delete globalThis.__dispatchAckProbe
    await runner.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

console.log('3. 端到端：慢建单先回「已受理」，领队结束回合后子单仍被建出、等终态并回灌：')
{
  const { captured, finished, children, events } = await runSlowDispatch('大仓慢派单', () => wait(SLOW_MS))
  const first = captured.first?.payload ?? {}
  check(!captured.first?.isError && first.accepted === true && first.pending === true && first.status === 'preparing' && !('childTaskId' in first),
    '慢建单：按快答窗口先回 accepted + pending（已受理·建单中），不带 childTaskId')
  check(captured.firstMs >= ACK_MS - 50 && captured.firstMs < SLOW_MS, `回包耗时落在快答窗口内（${captured.firstMs}ms < ${SLOW_MS}ms），不等建单完成`)
  check(String(first.nextStep).includes('不要重复派发'), '回包明确告知：已受理、勿重复派发、结果照常回灌')
  check(captured.dup?.payload?.accepted === true && captured.dup?.payload?.pending === true, '同键重复调用同样先回受理（不会误报失败诱发再派）')
  check(first.deliveryId?.startsWith('dlv_') && first.attemptId?.startsWith('att_') && first.payloadFingerprint?.length === 64
    && captured.dup?.payload?.deliveryId === first.deliveryId && captured.dup?.payload?.attemptId === first.attemptId
    && captured.dup?.payload?.dispatchId === first.dispatchId, '两次快答携带同一组已落盘凭证')
  check(finished.status === 'done', `领队任务正常完成（status=${finished.status}, error=${finished.error ?? ''}）`)
  check(children.length === 1 && children[0].status === 'done', `领队回合已结束，子单仍被建出并执行到终态；重复调用未建出第二张单（实建 ${children.length} 张）`)
  check(captured.feedbacks.length === 1 && captured.feedbacks[0].includes('慢建单的子单报告'), '回合末收编等到了在途建单：子单报告照常回灌给领队（不丢单、无空转回合）')
  const statusTexts = events.filter((event) => event.kind === 'status').map((event) => event.text)
  check(statusTexts.some((text) => text.includes('已受理') && text.includes('建立中')), '时间线留痕「已受理…建立中」：大仓等待期间看得见这单在途')
  check(events.filter((event) => event.type === 'agentdeck.action' && event.data?.action?.kind === 'delegate').length === 1, '建出子单后补落唯一 delegate 动作事件（委派卡片不丢、不重复）')
  check(captured.dispatchDesc.includes('pending') && captured.dispatchDesc.includes('切勿当作失败重复派发'), '工具说明写明慢建单的 pending 语义')
}

console.log('4. 端到端：慢建单超窗后异常 → 具名拒单在回合末回灌，不静默丢单：')
{
  const { captured, finished, children } = await runSlowDispatch('大仓建单异常', async () => {
    await wait(SLOW_MS)
    throw new Error('disk full')
  })
  check(captured.first?.payload?.pending === true, '异常发生在快答窗口之后：领队先拿到受理')
  check(finished.status === 'done', `领队任务正常完成（status=${finished.status}）`)
  check(children.length === 0, '异常建单没有留下子单')
  check(captured.feedbacks.length === 1 && captured.feedbacks[0].includes('disk full') && captured.feedbacks[0].includes('建单异常'),
    '建单异常在回合末具名回灌给领队（含原因），不静默丢单')
}

// ================= 5. P-1 断言 15：受理记录先于子 Task 与 pending 快答，放行后转 linked 且子单带三身份 =================
console.log('5. P-1 断言 15：受理记录先于子 Task 与 pending 快答，建单完成后转 linked：')
{
  setDispatchAckWindowForTest(15)
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ack-p1-15-repo-'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ack-p1-15-store-'))
  try {
    const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'smoke@example.invalid')
    git('config', 'user.name', 'Smoke')
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'v1\n')
    git('add', 'base.txt')
    git('commit', '-qm', 'init')

    const store = new TaskStore(tmpDir)
    const { TaskService } = await bundle('src/main/task-service.ts', 'task-service.cjs')
    const taskService = new TaskService({ store })

    let sawAcceptedBeforeChild = false
    let sawPendingBeforeChild = false
    let pendingAcceptedId = ''
    let childInputSeen = null
    let pendingAckPayload = null
    const leaderBackend = {
      id: 'mcpfake',
      label: 'McpFake',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'mcpfake' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        const res = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker1', prompt: '大仓建树受理时序检查' }, 31)
        pendingAckPayload = res.payload
        const ledgerAtAck = store.get(taskId)?.dispatchLedger
        const childrenAtAck = store.list().filter((t) => t.parentTaskId === taskId)
        const recAtAck = ledgerAtAck?.records?.[0]
        if (pendingAckPayload?.pending === true && childrenAtAck.length === 0) sawPendingBeforeChild = true
        if (recAtAck && recAtAck.state === 'accepted' && !recAtAck.childTaskId && childrenAtAck.length === 0) {
          sawAcceptedBeforeChild = true
          pendingAcceptedId = recAtAck.dispatchId
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派单' }, turn)
          events.onTurnEnd({ ok: true, response: '已派单' }, turn)
        })
        return {
          sessionId: 'sess_lead_15',
          turnScoped: true,
          async send(_content, nextTurn) {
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
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leaderBackend], ['workerfake', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, delegateMaxRounds: 2 })
    )
    runner.attachTeam(buildTeam)
    runner.attachTaskCreator({
      createChildTask(input) {
        childInputSeen = { dispatchId: input.dispatchId, requestSpanId: input.requestSpanId, segmentId: input.segmentId }
        return taskService.createChildTask(input)
      }
    })
    const leaderTask = taskService.create({ title: 'P1-15 受理先于子单', prompt: '执行建树派单', workdir: repoDir, backend: 'mcpfake', agentId: 'ag_lead' })
    runner.enqueue(leaderTask)
    const finished = await waitForStatus(store, leaderTask.id, ['done', 'failed'], 30_000)
    const finalLeader = store.get(leaderTask.id)
    const children = store.list().filter((t) => t.parentTaskId === leaderTask.id)
    const finalRec = finalLeader?.dispatchLedger?.records?.[0]

    check(finished.status === 'done', `P1-15 领队任务正常完成（status=${finished.status}）`)
    check(sawPendingBeforeChild, 'P1-15 pending 快答返回时子 Task 尚未创建')
    check(sawAcceptedBeforeChild && pendingAcceptedId.startsWith('dsp_'), `P1-15 pending 快答返回前账里已有 accepted 记录且无 childTaskId（dispatchId=${pendingAcceptedId || '无'}）`)
    check(pendingAckPayload?.deliveryId === finalRec?.deliveryId && pendingAckPayload?.attemptId === finalRec?.attemptId
      && pendingAckPayload?.payloadFingerprint === finalRec?.payloadFingerprint && !!finalRec?.deliveryId,
    'P1-15 快答凭证与持久账中的投递、尝试、指纹一致')
    check(
      children.length === 1
      && !!childInputSeen?.dispatchId && childInputSeen.dispatchId === pendingAcceptedId
      && childInputSeen.requestSpanId === finalLeader?.requestSpanId
      && childInputSeen.segmentId === finalLeader?.segmentId,
      'P1-15 交给 ChildTaskCreator 的建单入参即带 dispatchId / requestSpanId / segmentId 三个身份字段'
    )
    check(
      children[0]?.dispatchId === pendingAcceptedId
      && children[0]?.requestSpanId === finalLeader?.requestSpanId
      && children[0]?.segmentId === finalLeader?.segmentId,
      'P1-15 落盘子 Task 带有三个身份字段且与受理记录一致'
    )
    check(
      finalRec?.dispatchId === pendingAcceptedId
      && finalRec?.state === 'linked'
      && finalRec?.childTaskId === children[0]?.id
      && typeof finalRec?.linkedAt === 'number',
      `P1-15 建单完成后受理记录转 linked 并关联子单（state=${finalRec?.state ?? '无'}, childTaskId=${finalRec?.childTaskId ?? '无'}, reason=${finalRec?.failReason ?? '无'}）`
    )
    await runner.shutdown()
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
setDispatchAckWindowForTest(8_000)

if (failures > 0) {
  console.log(`\n❌ DISPATCH ACK SMOKE FAILED（${failures} 项）`)
  process.exit(1)
}
console.log('\n✅ DISPATCH ACK SMOKE PASSED')
