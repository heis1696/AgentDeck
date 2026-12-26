// 待发送队列（执行完成后自动发送）+ 立即发送（安全中断 + 保留会话续聊）冒烟
// 覆盖：store 迁移清洗（丢弃/截断/去重/上限）、运行中入队→done 后 FIFO 自动逐条发送、
// 过渡期与终态 isIdle() 精确、暂停守卫（failed/cancelled/pendingQuestion/<continue> 接力）、
// 编辑/单删/清空、sendFollowUpNow 正文直发与按 itemId 立即发送（detach 优先于 close）、
// 前置校验拒绝不误杀、并发锁、恰好已 done 的 dispatched 直发竞态、IPC 校验白名单。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
for (const [src, out] of [
  ['src/main/runner.ts', 'out/pfu-runner.cjs'],
  ['src/main/store.ts', 'out/pfu-store.cjs'],
  ['src/main/ipc-validation.ts', 'out/pfu-validation.cjs']
]) {
  await build({ entryPoints: [path.join(root, src)], outfile: path.join(root, out), bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] })
}
const { TaskRunner } = await import(pathToFileURL(path.join(root, 'out/pfu-runner.cjs')).href)
const { TaskStore, migrateTaskRecord } = await import(pathToFileURL(path.join(root, 'out/pfu-store.cjs')).href)
const validation = await import(pathToFileURL(path.join(root, 'out/pfu-validation.cjs')).href)

let passed = 0
const assert = (cond, msg) => {
  if (!cond) { console.error('❌', msg); process.exit(1) }
  passed++
  console.log('  ✓', msg)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(label, fn, timeout = 15_000) {
  const t0 = Date.now()
  for (;;) {
    const value = fn()
    if (value) return value
    if (Date.now() - t0 > timeout) { console.error('❌ timeout:', label); process.exit(1) }
    await sleep(25)
  }
}

// ---- 假后端：首回合可控收尾（holdFirstTurn / holdStart），续聊回合自动完成 ----
function makeBackend(tag, opts = {}) {
  const {
    supportsResume = true, detachable = true,
    firstText = '第一轮完成', firstOk = true, sendText = '追问回合完成',
    startDelayMs = 0, sendDelayMs = 40,
    holdFirstTurn = false, holdStart = false
  } = opts
  const log = { starts: [], sessionIds: [], sends: [], detaches: 0, closes: 0, stops: 0 }
  let seq = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const backend = {
    id: tag, label: tag, supportsResume,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, turn, resumeSessionId }) {
      log.starts.push({ prompt, resumeSessionId })
      if (holdStart) await gate
      const sessionId = `${tag}_s${++seq}`
      log.sessionIds.push(sessionId)
      const session = {
        sessionId,
        turnScoped: true,
        async send(content, nextTurn, sendOpts) {
          log.sends.push({ content, thinking: sendOpts?.thinking })
          await sleep(sendDelayMs)
          events.onEvent({ ts: Date.now(), kind: 'final', text: sendText }, nextTurn)
          events.onTurnEnd({ response: sendText, ok: true }, nextTurn)
        },
        async stop() { log.stops++ },
        async close() { log.closes++ },
        ...(detachable ? { async detach() { log.detaches++ } } : {})
      }
      const finishFirst = () => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: firstOk ? firstText : 'boom' }, turn)
        events.onTurnEnd(firstOk ? { response: firstText, ok: true } : { response: '', ok: false, error: 'boom' }, turn)
      }
      // 门只拦「首个会话的首回合」；重建/续聊回合一律自动收尾
      if (holdFirstTurn && seq === 1 && resumeSessionId === undefined) setTimeout(() => gate.then(finishFirst), 0)
      else setTimeout(finishFirst, startDelayMs)
      return session
    }
  }
  return { backend, log, release: () => release() }
}

function makeRunner(store, backends) {
  return new TaskRunner(store, new Map(backends.map((b) => [b.backend.id, b.backend])),
    () => ({ concurrency: 3, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), () => {})
}

const userTexts = (store, id) => store.readEvents(id, 0).filter((e) => e.kind === 'user').map((e) => e.text)
const statusTexts = (store, id) => store.readEvents(id, 0).filter((e) => e.kind === 'status').map((e) => e.text)

// =====================================================================
console.log('\n== 1. store 迁移清洗与持久化 ==')
{
  const base = { id: 't_mig', title: '标题', prompt: 'P', workdir: '', backend: 'fake', status: 'done', createdAt: 123, eventCount: 0 }
  const valid = (i) => ({ id: `pfu_${i}`, content: `条目${i}`, createdAt: 1700000000000 + i })
  const queue = [
    { id: 'pfu_ok', content: '  首条正文  ', createdAt: 1700000000000, relay: true },
    null,
    {},
    { id: '', content: 'x', createdAt: 1 },
    { id: 'pfu_bad', content: '   ', createdAt: 1 },
    { id: 'pfu_bad2', content: 'x', createdAt: 'nope' },
    { id: 'pfu_dup', content: '首个胜出', createdAt: 2 },
    { id: 'pfu_dup', content: '重复 id 丢弃', createdAt: 3 },
    { id: 'pfu_dirty1', content: '可选字段非法仅清洗自身', createdAt: 4, lastError: 42, updatedAt: -5 },
    ...Array.from({ length: 25 }, (_, i) => valid(i))
  ]
  const migrated = migrateTaskRecord({ ...base, pendingFollowUps: queue })
  const kept = migrated.pendingFollowUps
  assert(Array.isArray(kept) && kept.length === 20, '非法元素丢弃 + 按 id 去重 + 上限 20（截取前 20 条）')
  assert(kept[0].content === '首条正文' && kept[0].relay === true, '正文 trim 保留 + relay 保留')
  assert(kept[1].content === '首个胜出' && kept[2].content === '可选字段非法仅清洗自身', '去重先到先得 + 可选字段非法不否决整条')
  assert(kept[2].lastError === undefined && kept[2].updatedAt === undefined, '非法 lastError/updatedAt 被清洗')
  assert(kept[3].id === 'pfu_0', '上限截取保留队头 FIFO 序')

  const long = migrateTaskRecord({ ...base, pendingFollowUps: [{ id: 'pfu_long', content: 'x'.repeat(50_001), createdAt: 1 }] })
  assert(long.pendingFollowUps?.[0]?.content.length === 50_000, '超长正文截断至 MAX_PENDING_FOLLOWUP_CONTENT')

  assert(!Object.hasOwn(migrateTaskRecord({ ...base, pendingFollowUps: 'junk' }), 'pendingFollowUps'), '非数组整字段删除')
  assert(!Object.hasOwn(migrateTaskRecord({ ...base, pendingFollowUps: [] }), 'pendingFollowUps'), '清洗后为空删除字段')

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-store-'))
  try {
    const store = new TaskStore(dataDir)
    const task = store.create({ title: '持久化', prompt: 'P', workdir: '', backend: 'fake' })
    const item = { id: 'pfu_p1', content: '重启后仍在', createdAt: 1700000000000, relay: true }
    store.update(task.id, { pendingFollowUps: [item] })
    const reopened = new TaskStore(dataDir)
    assert(JSON.stringify(reopened.get(task.id)?.pendingFollowUps) === JSON.stringify([item]), 'pendingFollowUps 随索引重启后完整还原')
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

// =====================================================================
console.log('\n== 2. 运行中入队 → done 后 FIFO 自动逐条发送，isIdle 精确 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-fifo-'))
  const store = new TaskStore(dir)
  const b = makeBackend('b_fifo', { holdFirstTurn: true })
  const runner = makeRunner(store, [b])
  const task = store.create({ title: '队列任务', prompt: '初始需求', workdir: '', backend: 'b_fifo' })
  runner.enqueue(store.get(task.id))
  await waitFor('task running', () => store.get(task.id)?.status === 'running')

  const empty = await runner.enqueuePendingFollowUp(task.id, '   ')
  assert(empty.ok === false, '空正文入队被拒')
  const oversize = await runner.enqueuePendingFollowUp(task.id, 'x'.repeat(50_001))
  assert(oversize.ok === false, '超长正文入队被拒')

  const add1 = await runner.enqueuePendingFollowUp(task.id, '队列追问一号')
  assert(add1.ok === true && add1.queued === true && add1.item?.id?.startsWith('pfu_'), '运行中入队第 1 条')
  const add2 = await runner.enqueuePendingFollowUp(task.id, '队列追问二号', { relay: false })
  assert(add2.ok === true && add2.queued === true, '运行中入队第 2 条')
  assert(store.get(task.id)?.pendingFollowUps?.length === 2, '队列长度 2')
  assert(runner.isIdle() === false, '运行中 isIdle false')

  b.release()
  await waitFor('first done', () => store.get(task.id)?.status === 'done')
  await waitFor('queue drained', () => (store.get(task.id)?.pendingFollowUps?.length ?? 0) === 0)
  const texts = userTexts(store, task.id)
  assert(texts[1] === '队列追问一号' && texts[2] === '队列追问二号', 'FIFO 顺序逐条派发（先一号后二号）')
  assert(b.log.sends.length === 2 && b.log.sends[0].content === '队列追问一号' && b.log.sends[1].content === '队列追问二号', '两条均经会话续聊发出')
  await waitFor('final idle', () => store.get(task.id)?.status === 'done' && runner.isIdle() === true)
  assert(store.get(task.id)?.pendingFollowUps === undefined, '清空后队列字段移除')

  // 回归（错误码区分「已发出」与「不存在」）：自动发出后再删除，返回可判读的 already_sent 码
  const removeSent = runner.removePendingFollowUp(task.id, add1.item.id)
  assert(removeSent.ok === false && removeSent.code === 'pending_followup_already_sent' && removeSent.error === '该消息已自动发出', '删除已自动发出的条目带 pending_followup_already_sent 码')

  // 2a. 过渡期精确性：done 落库后、旧回合 finally 收尾前，管线在途账保活 isIdle() === false。
  // 注入一个永不收尾的旧 activeRun 模拟「旧回合尚未 finally」——drain 必须等待而非摘队头。
  const tHold = store.create({ title: '保活任务', prompt: 'P', workdir: '', backend: 'b_fifo' })
  runner.enqueue(store.get(tHold.id))
  await waitFor('hold task first done', () => store.get(tHold.id)?.status === 'done')
  await waitFor('hold task idle', () => runner.isIdle() === true)
  store.update(tHold.id, { pendingFollowUps: [{ id: 'pfu_hold', content: '过渡期保活', createdAt: Date.now() }] })
  let releaseHold
  const pendingWork = new Promise((resolve) => { releaseHold = resolve })
  runner.activeRuns.set(tHold.id, pendingWork)
  runner.pipeline.reopen(tHold.id)
  await runner.pipeline.settle(tHold.id, 'done', { actor: 'runner' })
  await sleep(150)
  assert(store.get(tHold.id)?.status === 'done' && store.get(tHold.id)?.pendingFollowUps?.length === 1, '旧回合未收尾时 drain 等待、不摘队头')
  assert(runner.isIdle() === false, '过渡期（done 但旧回合未 finally）isIdle() 经在途账保持 false')
  releaseHold()
  await waitFor('hold drained', () => store.get(tHold.id)?.pendingFollowUps === undefined)
  assert(userTexts(store, tHold.id).at(-1) === '过渡期保活', '旧回合收尾后队头按 FIFO 派发')
  await waitFor('hold final idle', () => store.get(tHold.id)?.status === 'done' && runner.isIdle() === true)
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

// =====================================================================
console.log('\n== 3. 暂停守卫：failed / cancelled / pendingQuestion / <continue> 接力 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-guard-'))
  const store = new TaskStore(dir)
  const bFail = makeBackend('b_fail', { firstOk: false })
  const bCancel = makeBackend('b_cancel', { holdFirstTurn: true })
  const bAuto = makeBackend('b_auto', {})
  const runner = makeRunner(store, [bFail, bCancel, bAuto])

  // 3a. failed：回合失败后入队保留，绝不自动发送
  const tFail = store.create({ title: '失败任务', prompt: 'P', workdir: '', backend: 'b_fail' })
  runner.enqueue(store.get(tFail.id))
  await waitFor('fail task failed', () => store.get(tFail.id)?.status === 'failed')
  const addFail = await runner.enqueuePendingFollowUp(tFail.id, '失败后的排队')
  assert(addFail.ok === true && addFail.queued === true, 'failed 任务可入队（queued）')
  await sleep(400)
  assert(store.get(tFail.id)?.pendingFollowUps?.length === 1 && store.get(tFail.id)?.status === 'failed', 'failed 不自动发送，队列保留')
  assert(runner.isIdle() === true, 'failed 守卫下 isIdle true')

  // 3b. cancelled：运行中入队后取消，队列保留
  const tCancel = store.create({ title: '取消任务', prompt: 'P', workdir: '', backend: 'b_cancel' })
  runner.enqueue(store.get(tCancel.id))
  await waitFor('cancel task running', () => store.get(tCancel.id)?.status === 'running')
  await runner.enqueuePendingFollowUp(tCancel.id, '取消前的排队')
  const cancelRes = await runner.cancel(tCancel.id, { reason: '手动停' })
  assert(cancelRes.ok === true, '运行中取消成功')
  await waitFor('cancel task cancelled', () => store.get(tCancel.id)?.status === 'cancelled')
  await sleep(400)
  assert(store.get(tCancel.id)?.pendingFollowUps?.length === 1, 'cancelled 不自动发送，队列保留')
  bCancel.release()

  // 3c. pendingQuestion：done + 待答选项栏 → 不自动发送
  const tQuestion = store.create({ title: '待答任务', prompt: 'P', workdir: '', backend: 'b_auto' })
  store.update(tQuestion.id, {
    status: 'done',
    pendingQuestion: {
      questionId: 'q1', status: 'pending', title: '选择', description: '请选择', createdAt: Date.now(),
      questions: [{ question: '选择', options: [{ label: 'A', recommended: true }], multiSelect: false, allowCustom: true }]
    }
  })
  store.update(tQuestion.id, { pendingFollowUps: [{ id: 'pfu_q1', content: '选项栏期间的排队', createdAt: Date.now() }] })
  runner.pipeline.reopen(tQuestion.id)
  await runner.pipeline.settle(tQuestion.id, 'done', { actor: 'runner' })
  await sleep(400)
  assert(store.get(tQuestion.id)?.pendingFollowUps?.length === 1, 'pendingQuestion 暂停守卫生效，队列保留')

  // 3d. <continue> 接力：存在同 issue 后继 → 不自动发送
  const tSource = store.create({ title: '接力源', prompt: 'P', workdir: '', backend: 'b_auto' })
  store.update(tSource.id, { status: 'done', issueId: 'iss_guard', result: '第一段完成' })
  store.create({ title: '▶ 下一阶段', prompt: '下一阶段简报', workdir: '', backend: 'b_auto', issueId: 'iss_guard', continuesFrom: tSource.id })
  store.update(tSource.id, { pendingFollowUps: [{ id: 'pfu_h1', content: '接力期间的排队', createdAt: Date.now() }] })
  runner.pipeline.reopen(tSource.id)
  await runner.pipeline.settle(tSource.id, 'done', { actor: 'runner' })
  await sleep(400)
  assert(store.get(tSource.id)?.pendingFollowUps?.length === 1, '<continue> 接力守卫生效，队列保留')
  assert(runner.isIdle() === true, '全部守卫场景无在途（isIdle true）')
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

// =====================================================================
console.log('\n== 4. 运行中编辑 / 单条删除 / 清空 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-edit-'))
  const store = new TaskStore(dir)
  const b = makeBackend('b_edit', { holdFirstTurn: true })
  const runner = makeRunner(store, [b])
  const task = store.create({ title: '编辑任务', prompt: 'P', workdir: '', backend: 'b_edit' })
  runner.enqueue(store.get(task.id))
  await waitFor('edit task running', () => store.get(task.id)?.status === 'running')
  const a = await runner.enqueuePendingFollowUp(task.id, '甲')
  const c = await runner.enqueuePendingFollowUp(task.id, '丙')

  const bad = await runner.enqueuePendingFollowUp(task.id, 'x'.repeat(50_001))
  assert(bad.ok === false, '编辑/入队共用长度上限校验')
  const updMissing = runner.updatePendingFollowUp(task.id, 'pfu_nope', '改')
  assert(updMissing.ok === false && updMissing.error === '待发送消息不存在或已被发送', '编辑不存在条目报错')
  const upd = runner.updatePendingFollowUp(task.id, c.item.id, '  丙改  ')
  assert(upd.ok === true, '编辑条目成功')
  let queue = store.get(task.id)?.pendingFollowUps ?? []
  assert(queue[1].content === '丙改' && queue[1].updatedAt > 0 && !queue[1].lastError, '编辑写 content/updatedAt 并清除 lastError')

  const delMissing = runner.removePendingFollowUp(task.id, 'pfu_nope')
  assert(delMissing.ok === false, '删除不存在条目报错')
  assert(delMissing.code === 'pending_followup_not_found', '删除不存在条目带 pending_followup_not_found 码（与已发出区分）')
  const busyFollowUp = await runner.followUp(task.id, '运行中直发试试')
  assert(busyFollowUp.ok === false && busyFollowUp.code === 'task_busy' && busyFollowUp.error.includes('任务正在运行'), '运行中 followUp 被拒并带 task_busy 码（渲染层据此兜底入队）')
  assert(runner.removePendingFollowUp(task.id, a.item.id).ok === true, '单条删除成功')
  queue = store.get(task.id)?.pendingFollowUps ?? []
  assert(queue.length === 1 && queue[0].content === '丙改', '删除后队列仅剩编辑后条目')
  assert(runner.removePendingFollowUp(task.id).ok === true, '清空整条队列成功')
  assert((store.get(task.id)?.pendingFollowUps?.length ?? 0) === 0, '清空后队列空')
  b.release()
  await waitFor('edit task done', () => store.get(task.id)?.status === 'done')
  await waitFor('edit final idle', () => runner.isIdle() === true)
  assert(userTexts(store, task.id).length === 1, '队列清空后 done 无自动派发')
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

// =====================================================================
console.log('\n== 5. sendFollowUpNow：按 itemId 立即发送（中断 + detach 保留会话）==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-now-'))
  const store = new TaskStore(dir)
  const b = makeBackend('b_int', { holdFirstTurn: true })
  const runner = makeRunner(store, [b])
  const task = store.create({ title: '中断任务', prompt: '初始需求', workdir: '', backend: 'b_int' })
  runner.enqueue(store.get(task.id))
  await waitFor('int task running', () => store.get(task.id)?.status === 'running')
  await waitFor('int session bound', () => !!store.get(task.id)?.sessionId)
  const a = await runner.enqueuePendingFollowUp(task.id, '立即发送甲')
  await runner.enqueuePendingFollowUp(task.id, '留在队列的乙')

  const res = await runner.sendFollowUpNow(task.id, { itemId: a.item.id })
  assert(res.ok === true && res.interrupted === true, 'itemId 立即发送：中断当前回合')
  const removeNowSent = runner.removePendingFollowUp(task.id, a.item.id)
  assert(removeNowSent.ok === false && removeNowSent.code === 'pending_followup_already_sent', '立即发送取走的条目同样标记为已发出')
  assert(b.log.detaches === 1 && b.log.closes === 0, 'detach() 优先于 close()（服务端可恢复会话不被销毁）')
  let queue = store.get(task.id)?.pendingFollowUps ?? []
  assert(queue.length === 1 && queue[0].content === '留在队列的乙', '队列其余条目保持不动')
  // sendFollowUpNow 受理即返回，重建会话在其后异步启动；队列须在此之前取，否则可能已被自动派发
  await waitFor('int resume start', () => b.log.starts.length === 2)
  assert(b.log.starts.at(-1)?.resumeSessionId === b.log.sessionIds[0], '续聊经首回合 sessionId resume 重建（会话上下文保留）')
  const statusTextsJoined = statusTexts(store, task.id).join('|')
  assert(statusTextsJoined.includes('⚡ 已中断当前回合，立即发送新追问'), '时间线写 ⚡ 自定义打断文案')
  const texts = userTexts(store, task.id)
  assert(texts[1] === '立即发送甲', '立即发送的正文落 user 事件')
  await waitFor('int task done', () => store.get(task.id)?.status === 'done')
  await waitFor('int drained', () => (store.get(task.id)?.pendingFollowUps?.length ?? 0) === 0 && runner.isIdle() === true)
  assert(b.log.sends.some((s) => s.content === '留在队列的乙'), '发送完成后剩余队列条目仍按 FIFO 自动派发')
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

// =====================================================================
console.log('\n== 6. sendFollowUpNow：正文直发 + 并发锁 + 前置校验拒绝不误杀 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-reject-'))
  const store = new TaskStore(dir)
  const bDirect = makeBackend('b_direct', { holdFirstTurn: true })
  const bSlow = makeBackend('b_slow', { holdStart: true })
  const bNoRes = makeBackend('b_nores', { supportsResume: false, holdFirstTurn: true })
  const bMissing = makeBackend('b_missing', { holdFirstTurn: true })
  const bBg = makeBackend('b_bg', { holdFirstTurn: true, startDelayMs: 40 })
  const bToctou = makeBackend('b_toctou', { startDelayMs: 10, sendDelayMs: 60 })
  const bAuto = makeBackend('b_auto2', {})
  const runner = makeRunner(store, [bDirect, bSlow, bNoRes, bMissing, bBg, bToctou, bAuto])

  // 6a. 正文直发：无队列参与，中断后立即续聊
  const tDirect = store.create({ title: '直发任务', prompt: 'P', workdir: '', backend: 'b_direct' })
  runner.enqueue(store.get(tDirect.id))
  await waitFor('direct running', () => store.get(tDirect.id)?.status === 'running')
  await waitFor('direct session bound', () => !!store.get(tDirect.id)?.sessionId)
  const p1 = runner.sendFollowUpNow(tDirect.id, { content: '  直接正文  ' })
  const p2 = runner.sendFollowUpNow(tDirect.id, { content: '并发第二条' })
  const [r1, r2] = await Promise.all([p1, p2])
  assert(r1.ok === true && r1.interrupted === true, '正文直发成功且标记 interrupted')
  assert(r2.ok === false && r2.error === '正在中断当前回合，请稍候', '并发第二次立即发送被锁拒绝')
  assert(bDirect.log.detaches === 1 && bDirect.log.closes === 0, '直发中断同样 detach 保留会话')
  assert(userTexts(store, tDirect.id)[1] === '直接正文', '直发正文 trim 后落 user 事件')
  await waitFor('direct done', () => store.get(tDirect.id)?.status === 'done')
  await waitFor('direct idle', () => runner.isIdle() === true)

  // 6b. 会话尚未建立：拒绝且不中断
  const tSlow = store.create({ title: '慢启动任务', prompt: 'P', workdir: '', backend: 'b_slow' })
  runner.enqueue(store.get(tSlow.id))
  await waitFor('slow running', () => store.get(tSlow.id)?.status === 'running')
  const rSlow = await runner.sendFollowUpNow(tSlow.id, { content: '太快了' })
  assert(rSlow.ok === false && rSlow.error.includes('当前会话尚未建立完成'), '会话未建立时拒绝立即发送')
  assert(store.get(tSlow.id)?.status === 'running', '拒绝后任务仍在运行（未误杀）')
  bSlow.release()
  await waitFor('slow done', () => store.get(tSlow.id)?.status === 'done')
  await waitFor('slow idle', () => runner.isIdle() === true)

  // 6c. 不支持 resume 的后端：拒绝且不中断
  const tNoRes = store.create({ title: '无恢复任务', prompt: 'P', workdir: '', backend: 'b_nores' })
  runner.enqueue(store.get(tNoRes.id))
  await waitFor('nores running', () => store.get(tNoRes.id)?.status === 'running')
  const rNoRes = await runner.sendFollowUpNow(tNoRes.id, { content: '打断试试' })
  assert(rNoRes.ok === false && rNoRes.error.includes('不支持打断后立即续聊'), '不支持 resume 时拒绝立即发送')
  assert(store.get(tNoRes.id)?.status === 'running', '拒绝后任务仍在运行（未误杀）')
  assert(bNoRes.log.detaches === 0 && bNoRes.log.closes === 0, '拒绝路径零会话副作用')
  bNoRes.release()
  await waitFor('nores done', () => store.get(tNoRes.id)?.status === 'done')
  await waitFor('nores idle', () => runner.isIdle() === true)

  // 6d. queued 任务：拒绝
  const tQueued = store.create({ title: '排队任务', prompt: 'P', workdir: '', backend: 'b_auto2' })
  const rQueued = await runner.sendFollowUpNow(tQueued.id, { content: '还没开始' })
  assert(rQueued.ok === false && rQueued.error === '任务尚未开始执行，请先加入待发送队列', 'queued 任务拒绝立即发送')

  // 6e. 恰好已 done 且队列为空 → 直发竞态（dispatched）
  const tRace = store.create({ title: '竞态任务', prompt: 'P', workdir: '', backend: 'b_auto2' })
  runner.enqueue(store.get(tRace.id))
  await waitFor('race done', () => store.get(tRace.id)?.status === 'done')
  await waitFor('race idle', () => runner.isIdle() === true)
  const rRace = await runner.enqueuePendingFollowUp(tRace.id, '点击瞬间已完成')
  assert(rRace.ok === true && rRace.dispatched === true && rRace.queued === undefined, 'done 瞬间入队直接派发（dispatched）')
  await waitFor('race followup recorded', () => userTexts(store, tRace.id).length === 2)
  assert(userTexts(store, tRace.id)[1] === '点击瞬间已完成', 'dispatched 正文落 user 事件')
  await waitFor('race idle again', () => store.get(tRace.id)?.status === 'done' && runner.isIdle() === true)

  // 6f. done 但无会话可恢复时按 itemId 立即发送失败 → 条目恢复回队列
  const tDead = store.create({ title: '无会话任务', prompt: 'P', workdir: '', backend: 'b_auto2' })
  store.update(tDead.id, { status: 'done', result: '完成' })
  store.update(tDead.id, { pendingFollowUps: [{ id: 'pfu_dead', content: '排队甲', createdAt: Date.now() }] })
  const rDead = await runner.sendFollowUpNow(tDead.id, { itemId: 'pfu_dead' })
  assert(rDead.ok === false && rDead.error === '无会话可恢复', '无会话可恢复时立即发送失败')
  const restored = store.get(tDead.id)?.pendingFollowUps ?? []
  assert(restored.length === 1 && restored[0].id === 'pfu_dead' && restored[0].lastError?.includes('无会话可恢复'), '失败后条目带 lastError 恢复回队列原位')
  assert(runner.isIdle() === true, '失败恢复后无在途残留')

  // 6g. 不存在的 itemId 立即发送直接拒绝，不误中断正在运行的任务
  const tMissing = store.create({ title: '缺条目任务', prompt: 'P', workdir: '', backend: 'b_missing' })
  runner.enqueue(store.get(tMissing.id))
  await waitFor('missing running', () => store.get(tMissing.id)?.status === 'running')
  await waitFor('missing session', () => !!store.get(tMissing.id)?.sessionId)
  const rMissing = await runner.sendFollowUpNow(tMissing.id, { itemId: 'pfu_ghost' })
  assert(rMissing.ok === false && rMissing.error === '待发送消息不存在或已被发送', '不存在的 itemId 拒绝立即发送')
  assert(store.get(tMissing.id)?.status === 'running', '不存在的 itemId 不会误杀运行中任务')
  bMissing.release()
  await waitFor('missing done', () => store.get(tMissing.id)?.status === 'done')
  await waitFor('missing idle', () => runner.isIdle() === true)

  // 6h（P1-2 回归）：后台任务等待态下触发立即发送（cancel → followUp），backgroundWait 必须被清空，绝不带入新回合
  const tBg = store.create({ title: '后台等待立即发送', prompt: 'P', workdir: '', backend: 'b_bg' })
  runner.enqueue(store.get(tBg.id))
  await waitFor('bg running', () => store.get(tBg.id)?.status === 'running')
  await waitFor('bg session', () => !!store.get(tBg.id)?.sessionId)
  store.update(tBg.id, {
    backgroundWait: {
      since: Date.now() - 5000,
      lastProgressAt: Date.now(),
      canCompleteNow: true,
      tasks: [{ id: 'bg1', kind: 'shell', label: 'npm test', startedAt: Date.now() - 5000 }]
    }
  })
  assert(!!store.get(tBg.id)?.backgroundWait?.tasks?.length, '注入模拟后台等待态生效')
  const rBgNow = await runner.sendFollowUpNow(tBg.id, { content: '打断并换思路' })
  assert(rBgNow.ok === true && rBgNow.interrupted === true, '后台等待态下立即发送成功')
  assert(store.get(tBg.id)?.backgroundWait === undefined, '立即发送后 backgroundWait 已清空（新回合无幽灵等待横幅）')
  await waitFor('bg done', () => store.get(tBg.id)?.status === 'done')
  assert(store.get(tBg.id)?.backgroundWait === undefined, '新回合结束后 backgroundWait 保持清空')
  await waitFor('bg idle', () => runner.isIdle() === true)

  // 6i（P2-2 回归）：enqueuePendingFollowUp 直发快路径 TOCTOU（判定 done 后、followUp 认领前任务并发变 running）→ 自动改入待发送队列不丢失
  const tToctou = store.create({ title: '直发TOCTOU', prompt: 'P', workdir: '', backend: 'b_toctou' })
  runner.enqueue(store.get(tToctou.id))
  await waitFor('toctou done 1', () => store.get(tToctou.id)?.status === 'done')
  await waitFor('toctou idle 1', () => runner.isIdle() === true)
  const origFollowUp = runner.followUp.bind(runner)
  let intercepted = false
  runner.followUp = async (id, content, opts) => {
    if (!intercepted && id === tToctou.id) {
      intercepted = true
      // 模拟并发其他通道先一步把任务拉入 running，使本次直发被拒
      await origFollowUp(id, '并发抢跑消息', { wait: false })
      return { ok: false, error: '任务正在运行' }
    }
    return origFollowUp(id, content, opts)
  }
  const rToctou = await runner.enqueuePendingFollowUp(tToctou.id, '被抢跑兜底入队的消息')
  runner.followUp = origFollowUp
  assert(rToctou.ok === true && rToctou.queued === true && rToctou.item?.content === '被抢跑兜底入队的消息', '直发快路径遇并发 running TOCTOU 自动回落入队不丢消息')
  assert(store.get(tToctou.id)?.pendingFollowUps?.length === 1, '兜底入队后待发送队列含 1 条')
  await waitFor('toctou drained all', () => store.get(tToctou.id)?.status === 'done' && (store.get(tToctou.id)?.pendingFollowUps?.length ?? 0) === 0 && runner.isIdle() === true)
  assert(userTexts(store, tToctou.id).includes('并发抢跑消息') && userTexts(store, tToctou.id).includes('被抢跑兜底入队的消息'), '并发抢跑消息与兜底入队消息均完整落盘且按序派发')

  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

// =====================================================================
console.log('\n== 7. IPC 校验函数白名单与异常输入 ==')
{
  const add = validation.parsePendingFollowUpAdd({ content: '  hi  ', relay: true })
  assert(add.content === 'hi' && add.relay === true, 'parsePendingFollowUpAdd：trim + relay')
  assert(validation.parsePendingFollowUpAdd({ content: 'x'.repeat(50_001) }).content.length === 50_000, 'parsePendingFollowUpAdd：超长钳制')
  const throws = (fn, label) => {
    try { fn(); console.error('❌', label); process.exit(1) } catch { passed++; console.log('  ✓', label) }
  }
  throws(() => validation.parsePendingFollowUpAdd({ content: 'x', extra: 1 }), 'parsePendingFollowUpAdd：未知字段拒绝')
  throws(() => validation.parsePendingFollowUpAdd({ content: 42 }), 'parsePendingFollowUpAdd：非字符串正文拒绝')
  throws(() => validation.parsePendingFollowUpAdd({ relay: true }), 'parsePendingFollowUpAdd：缺正文拒绝')
  assert(validation.parsePendingFollowUpUpdate(' it1 ', '  改后 ').content === '改后', 'parsePendingFollowUpUpdate：itemId+正文')
  throws(() => validation.parsePendingFollowUpUpdate('  ', 'x'), 'parsePendingFollowUpUpdate：空 itemId 拒绝')
  assert(JSON.stringify(validation.parsePendingFollowUpRemove(undefined)) === '{}', 'parsePendingFollowUpRemove：省略 = 清空')
  assert(validation.parsePendingFollowUpRemove(' pfu_1 ').itemId === 'pfu_1', 'parsePendingFollowUpRemove：指定条目')
  assert(validation.parseSendFollowUpNow({ content: 'a' }).content === 'a', 'parseSendFollowUpNow：仅 content')
  assert(validation.parseSendFollowUpNow({ itemId: 'i', relay: true }).itemId === 'i', 'parseSendFollowUpNow：仅 itemId + relay')
  const nowFull = validation.parseSendFollowUpNow({ content: 'a', thinking: 'high', thinkingSource: 'user', thinkingReason: '测试', skipTriage: true })
  assert(nowFull.thinking === 'high' && nowFull.thinkingSource === 'user' && nowFull.thinkingReason === '测试' && nowFull.skipTriage === true, 'parseSendFollowUpNow：思考档位透传')
  throws(() => validation.parseSendFollowUpNow({}), 'parseSendFollowUpNow：二者皆空拒绝')
  throws(() => validation.parseSendFollowUpNow({ content: 'a', itemId: 'i' }), 'parseSendFollowUpNow：同时提供拒绝')
  throws(() => validation.parseSendFollowUpNow({ content: 'a', bogus: 1 }), 'parseSendFollowUpNow：未知字段拒绝')
  throws(() => validation.parseSendFollowUpNow({ content: 'a', thinking: 'bogus' }), 'parseSendFollowUpNow：非法思考档位拒绝')
  throws(() => validation.parseSendFollowUpNow([]), 'parseSendFollowUpNow：非对象拒绝')
  // A1 来源可信：parseFollowUpOptions 拒绝外部伪造 origin
  throws(() => validation.parseFollowUpOptions({ origin: 'user' }), 'parseFollowUpOptions：拒绝外部伪造 origin=user')
  throws(() => validation.parseFollowUpOptions({ origin: 'system' }), 'parseFollowUpOptions：拒绝外部伪造 origin=system')
  assert(!Object.hasOwn(validation.parseFollowUpOptions({ relay: false }), 'origin'), 'parseFollowUpOptions：合法选项不含 origin')
}

// =====================================================================
console.log('\n== 8. A1 续聊重评锚点：立即发送 / 队列自动发送 / 入队即转续聊 + 原文与队列纯净 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-a1-'))
  const store = new TaskStore(dir)
  const b = makeBackend('b_a1', { holdFirstTurn: true })
  const runner = makeRunner(store, [b])
  const lead = { id: 'ag_lead', name: 'Lead', backend: 'b_a1', role: '领队', subordinates: ['ag_w', 'ag_ro'] }
  const team = [
    lead,
    { id: 'ag_w', name: 'Coder', backend: 'b_a1', role: '开发' },
    { id: 'ag_ro', name: 'Reviewer', backend: 'b_a1', role: '审校', sharedWorkspace: true }
  ]
  runner.attachTeam(() => team)
  const countAnchor = (text) => (text.match(/【领队调度】/g) ?? []).length
  const expectedAnchor = '【领队调度】可写 1 / 只读 1 · 委派剩余 6 轮。若本次新增或改变交付物，请重新评估分工，不沿用上轮决定。'

  const task = store.create({ title: '领队队列测试', prompt: '初始任务', workdir: '', backend: 'b_a1', agentId: 'ag_lead' })
  runner.enqueue(store.get(task.id))
  await waitFor('a1 running', () => store.get(task.id)?.status === 'running')
  await waitFor('a1 session bound', () => !!store.get(task.id)?.sessionId)

  // 入队两条：先检查待发送队列正文纯净（断言 4），再验证立即发送与队列自动发送（断言 5）
  const q1 = await runner.enqueuePendingFollowUp(task.id, '队列自动发送消息')
  const q2 = await runner.enqueuePendingFollowUp(task.id, '立即中断发送消息')
  assert(q1.ok && q1.queued && q2.ok && q2.queued, 'A1 两条待发送消息成功入队')
  const storedQueue = store.get(task.id)?.pendingFollowUps ?? []
  assert(
    storedQueue.length === 2
    && storedQueue[0].content === '队列自动发送消息' && !storedQueue[0].content.includes('【领队调度】')
    && storedQueue[1].content === '立即中断发送消息' && !storedQueue[1].content.includes('【领队调度】'),
    'A1-4 待发送队列正文保持用户原文，不含宿主追加调度文本'
  )

  // 路径 1：立即发送（sendFollowUpNow 中断当前回合经 resume 重建发送）
  const sendNowRes = await runner.sendFollowUpNow(task.id, { itemId: q2.item.id })
  assert(sendNowRes.ok === true && sendNowRes.interrupted === true, 'A1-5 立即发送中断当前回合成功')
  await waitFor('a1 resume start', () => b.log.starts.length === 2)
  const resumeStart = b.log.starts.at(-1)
  assert(
    resumeStart?.prompt?.includes('立即中断发送消息')
    && resumeStart?.prompt?.includes(expectedAnchor)
    && countAnchor(resumeStart.prompt) === 1,
    'A1-5 普通立即发送（sendFollowUpNow）包含且仅包含一个重评锚点'
  )

  // 等待立即发送完成，并自动排空剩余队列（路径 2：队列自动发送）
  await waitFor('a1 queue drained', () => store.get(task.id)?.status === 'done' && (store.get(task.id)?.pendingFollowUps?.length ?? 0) === 0 && runner.isIdle() === true)
  const drainedSend = b.log.sends.find((s) => s.content.includes('队列自动发送消息'))
  assert(
    !!drainedSend && drainedSend.content.includes(expectedAnchor) && countAnchor(drainedSend.content) === 1,
    'A1-5 队列自动发送（maybeSchedulePendingFollowUpDrain）包含且仅包含一个重评锚点'
  )

  // 路径 3：任务已 done 时入队即转续聊（enqueuePendingFollowUp done 快路径）
  const directRes = await runner.enqueuePendingFollowUp(task.id, '入队即转续聊消息')
  assert(directRes.ok === true && directRes.dispatched === true, 'A1-5 done 态入队立即转续聊')
  await waitFor('a1 direct done', () => userTexts(store, task.id).includes('入队即转续聊消息') && store.get(task.id)?.status === 'done' && runner.isIdle() === true)
  const directSend = b.log.sends.find((s) => s.content.includes('入队即转续聊消息'))
  assert(
    !!directSend && directSend.content.includes(expectedAnchor) && countAnchor(directSend.content) === 1,
    'A1-5 入队即转续聊（enqueuePendingFollowUp directDispatch）包含且仅包含一个重评锚点'
  )

  // 对照：显式接力（relay: true）经立即发送/快路径均不注入锚点
  const relayRes = await runner.enqueuePendingFollowUp(task.id, '人工接力确认', { relay: true })
  assert(relayRes.ok === true && relayRes.dispatched === true, 'A1-6 显式接力快路径成功')
  await waitFor('a1 relay done', () => userTexts(store, task.id).includes('人工接力确认') && store.get(task.id)?.status === 'done' && runner.isIdle() === true)
  const relaySend = b.log.sends.find((s) => s.content.includes('人工接力确认'))
  assert(!!relaySend && !relaySend.content.includes('【领队调度】'), 'A1-6 显式接力（relay=true）即便来自用户队列也不注入锚点')

  // 时间线全部 user 事件纯净（断言 4）
  const allUserEvents = userTexts(store, task.id)
  assert(
    allUserEvents.includes('立即中断发送消息')
    && allUserEvents.includes('队列自动发送消息')
    && allUserEvents.includes('入队即转续聊消息')
    && allUserEvents.every((t) => !t.includes('【领队调度】')),
    'A1-4 时间线用户原文事件不含宿主追加的调度文本'
  )

  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n✅ smoke-pending-followup 全部通过（${passed} 项断言）`)
