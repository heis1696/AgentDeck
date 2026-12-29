// 待发送队列（执行完成后自动发送）+ 立即发送（安全中断 + 保留会话续聊）冒烟
// 覆盖：store 迁移清洗（丢弃/截断/去重/上限）、运行中入队→done 后 FIFO 自动逐条发送、
// 过渡期与终态 isIdle() 精确、暂停守卫（failed/cancelled/pendingQuestion/<continue> 接力）、
// 编辑/单删/清空、sendFollowUpNow 正文直发与按 itemId 立即发送（detach 优先于 close）、
// 前置校验拒绝不误杀、并发锁、恰好已 done 的 dispatched 直发竞态、IPC 校验白名单、
// 阶段3 停止并发送安全（expected 核验 runId/requestSpanId/需求版本、无条件守后继/转接/暂停/停止/
// 未决外部动作/未送达更正、pendingQuestion 阻止强发不误清问卷、摘队前再核与等待后复核问卷/后继/
// 归属防错投（owner 清空不误拒）、超时或 cancel warning 一律失败回插不投递、仅尝试取走不误报已发出、
// 暂停只认 relayControl 且显式恢复不受链上旧历史影响、多目标更正任一未送达即拦、
// 快路径与自动 drain 同守卫）。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

const root = path.resolve(import.meta.dirname, '..')
const crashChild = process.argv[2] === '--pending-crash'
if (!crashChild) for (const [src, out] of [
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

function makeRunner(store, backends, onTaskChanged = () => {}) {
  return new TaskRunner(store, new Map(backends.map((b) => [b.backend.id, b.backend])),
    () => ({ concurrency: 3, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), onTaskChanged)
}

const userTexts = (store, id) => store.readEvents(id, 0).filter((e) => e.kind === 'user').map((e) => e.text)
const statusTexts = (store, id) => store.readEvents(id, 0).filter((e) => e.kind === 'status').map((e) => e.text)

// 子进程在真实索引或 JSONL 写入后退出，绕过 shutdown 和所有 finally。
if (crashChild) {
  const [, , , dir, point, mode] = process.argv
  const store = new TaskStore(dir)
  const backend = makeBackend('crash')
  const runner = makeRunner(store, [backend])
  const task = store.create({ title: '崩溃窗口', prompt: 'P', workdir: '', backend: 'crash' })
  store.update(task.id, { status: 'done', sessionId: 'seed' })
  if (mode !== 'direct') {
    store.update(task.id, { pendingFollowUps: [{ id: 'same', content: '追问', createdAt: Date.now() }] })
  }
  const transaction = store.transaction.bind(store)
  store.transaction = action => {
    const result = transaction(action)
    const item = store.get(task.id)?.pendingFollowUps?.[0]
    if (item && (point === 'bound' ? item.state === 'sending' && item.runId : item.state === point)) process.exit(73)
    return result
  }
  const trackMap = runner.trackMap.bind(runner)
  runner.trackMap = (...args) => {
    if (point === 'event') process.exit(73)
    const tracked = trackMap(...args)
    if (point === 'tracked') process.exit(73)
    return tracked
  }
  if (mode === 'direct') await runner.enqueuePendingFollowUp(task.id, '追问')
  else if (mode === 'manual') await runner.sendFollowUpNow(task.id, { itemId: 'same' })
  else runner.maybeSchedulePendingFollowUpDrain(task.id)
  await waitFor('crash point', () => false, 5000)
}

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

  // 回归（错误码区分「已发出」与「不存在」）：自动发出后再删除，返回可判读的 already_sent 码与 accepted 撤回态
  const removeSent = runner.removePendingFollowUp(task.id, add1.item.id)
  assert(removeSent.ok === false && removeSent.withdrawal === 'accepted' && removeSent.code === 'pending_followup_already_sent' && removeSent.error === '该消息已自动发出', '删除已自动发出的条目带 pending_followup_already_sent 码与 accepted')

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

  // 3e（A4 反向顺序）：有效后继已存在，用户又发到旧目标 → 入队保留 + 明确留痕，不静默滞留
  const revAdd = await runner.enqueuePendingFollowUp(tSource.id, '后继已存在后的新消息')
  assert(revAdd.ok === true && revAdd.queued === true, 'A4 反向顺序：后继已存在时新消息仍入队（草稿保护）')
  assert(store.get(tSource.id)?.pendingFollowUps?.some((e) => e.content === '后继已存在后的新消息'), 'A4 反向顺序：新消息入队原样保留')
  assert(statusTexts(store, tSource.id).some((t) => t.includes('已有接力后继') && t.includes('不会自动发送')), 'A4 反向顺序：时间线明确提示不会自动发送与手动处置')
  assert(store.get(tSource.id)?.pendingFollowUps?.some((e) => e.id === 'pfu_h1'), 'A4 反向顺序：既有待发项保留（手工处置权限不收走）')
  await sleep(300)
  assert(store.get(tSource.id)?.pendingFollowUps?.length === 2, 'A4 反向顺序：有后继时不自动派发，两条均保留')

  // 3f（A4 直发失败回退）：done 快路径直发失败 → 回插队列带 lastError 留痕，不丢消息
  const tDirectFail = store.create({ title: '直发失败任务', prompt: 'P', workdir: '', backend: 'b_auto' })
  store.update(tDirectFail.id, { status: 'done', result: '完成' })
  const failAdd = await runner.enqueuePendingFollowUp(tDirectFail.id, '直发失败也要保住的消息')
  assert(failAdd.ok === true && failAdd.queued === true && failAdd.dispatched === undefined, 'A4 直发失败回退：失败后回插队列而非报错丢消息')
  const failQueue = store.get(tDirectFail.id)?.pendingFollowUps ?? []
  assert(failQueue.length === 1 && failQueue[0].content === '直发失败也要保住的消息' && (failQueue[0].lastError ?? '').length > 0, 'A4 直发失败回退：条目带 lastError 保留在队列')
  assert(statusTexts(store, tDirectFail.id).some((t) => t.includes('自动发送失败') && t.includes('已保留在待发送队列')), 'A4 直发失败回退：时间线留痕可恢复处置')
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
  assert(delMissing.ok === false && delMissing.withdrawal === 'uncertain', '删除不存在条目保守返回待核对')
  assert(delMissing.code === 'pending_followup_not_found', '删除不存在条目带 pending_followup_not_found 码（与已发出区分）')
  const busyFollowUp = await runner.followUp(task.id, '运行中直发试试')
  assert(busyFollowUp.ok === false && busyFollowUp.code === 'task_busy' && busyFollowUp.error.includes('任务正在运行'), '运行中 followUp 被拒并带 task_busy 码（渲染层据此兜底入队）')
  const rmSingle = runner.removePendingFollowUp(task.id, a.item.id)
  assert(rmSingle.ok === true && rmSingle.withdrawal === 'removed', '单条删除成功且返回 removed')
  queue = store.get(task.id)?.pendingFollowUps ?? []
  assert(queue.length === 1 && queue[0].content === '丙改', '删除后队列仅剩编辑后条目')
  const rmAll = runner.removePendingFollowUp(task.id)
  assert(rmAll.ok === true && rmAll.withdrawal === 'removed', '清空整条队列成功且返回 removed')
  const rmEmpty = runner.removePendingFollowUp(task.id)
  assert(rmEmpty.ok === true && rmEmpty.withdrawal === 'removed', '空队列整队清空幂等成功且返回 removed')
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
  assert(removeNowSent.ok === false && removeNowSent.withdrawal === 'accepted' && removeNowSent.code === 'pending_followup_already_sent', '立即发送取走的条目同样标记为已发出与 accepted')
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

// =====================================================================
console.log('\n== 9. 阶段3 停止并发送安全：expected 核验 / 问卷保护 / 归属复核 / 超时 warning / drain 暂停守卫 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-stage3-'))
  const store = new TaskStore(dir)
  const b9a = makeBackend('b_9a', { holdFirstTurn: true })
  const b9b = makeBackend('b_9b', { holdFirstTurn: true })
  const b9e = makeBackend('b_9e', { holdFirstTurn: true })
  const b9e2 = makeBackend('b_9e2', { holdFirstTurn: true })
  const b9f = makeBackend('b_9f', { holdFirstTurn: true })
  const b9f2 = makeBackend('b_9f2', { holdFirstTurn: true })
  const bAuto3 = makeBackend('b_auto3', {})
  const runner = makeRunner(store, [b9a, b9b, b9e, b9e2, b9f, b9f2, bAuto3])
  const relayProgressOf = (taskId, version) => ({
    rootTaskId: taskId, source: 'user', startedAt: Date.now(), reason: 'smoke',
    stage: 1, stageTaskId: taskId, planVersion: 1, requirementVersion: version, state: 'active'
  })

  // 9a. expected 全命中：按观察到的 runId + 需求版本停止并发送成功
  const t9a = store.create({ title: 'expected命中', prompt: 'P', workdir: '', backend: 'b_9a' })
  store.update(t9a.id, { relayProgress: relayProgressOf(t9a.id, 2) })
  runner.enqueue(store.get(t9a.id))
  await waitFor('9a running', () => store.get(t9a.id)?.status === 'running')
  await waitFor('9a session', () => !!store.get(t9a.id)?.sessionId)
  await waitFor('9a runId', () => !!store.get(t9a.id)?.runId)
  const runId9a = store.get(t9a.id).runId
  const r9a = await runner.sendFollowUpNow(t9a.id, {
    content: '停止并发送新要求',
    expected: { taskId: t9a.id, runId: runId9a, requestSpanId: store.get(t9a.id).requestSpanId ?? null, requirementVersion: 2 }
  })
  assert(r9a.ok === true && r9a.interrupted === true, '9a expected 全命中：停止并发送成功且标记 interrupted')
  await waitFor('9a user event', () => userTexts(store, t9a.id)[1] === '停止并发送新要求')
  await waitFor('9a done', () => store.get(t9a.id)?.status === 'done')
  await waitFor('9a idle', () => runner.isIdle() === true)
  b9a.release()

  // 9b. expected.runId 过期：拒绝对旧运行停止并发送，不误杀运行中的任务
  const t9b = store.create({ title: 'runId过期', prompt: 'P', workdir: '', backend: 'b_9b' })
  runner.enqueue(store.get(t9b.id))
  await waitFor('9b running', () => store.get(t9b.id)?.status === 'running')
  await waitFor('9b session', () => !!store.get(t9b.id)?.sessionId)
  const runId9b = store.get(t9b.id)?.runId
  const r9b = await runner.sendFollowUpNow(t9b.id, {
    content: '对着旧运行发',
    expected: { taskId: t9b.id, runId: 'run_stale', requestSpanId: null, requirementVersion: 1 }
  })
  assert(r9b.ok === false && r9b.error.includes('目标运行已变化'), '9b expected.runId 过期被拒（目标运行已变化）')
  assert(store.get(t9b.id)?.status === 'running' && store.get(t9b.id)?.runId === runId9b, '9b 拒绝后运行与归属不变（未误杀）')
  assert(b9b.log.detaches === 0 && b9b.log.closes === 0, '9b 拒绝路径零会话副作用')
  assert(!userTexts(store, t9b.id).includes('对着旧运行发'), '9b 拒绝后无投递（消息未落 user 事件）')
  b9b.release()
  await waitFor('9b done', () => store.get(t9b.id)?.status === 'done')

  // 9c. expected.requirementVersion 过期：done 目标上拒绝旧版本指令；匹配后直接续聊
  const t9c = store.create({ title: '需求版本核验', prompt: 'P', workdir: '', backend: 'b_auto3' })
  store.update(t9c.id, { status: 'done', result: '完成', sessionId: 'seed_9c', relayProgress: relayProgressOf(t9c.id, 3) })
  const r9cBad = await runner.sendFollowUpNow(t9c.id, {
    content: '基于 v1 的旧指令', expected: { taskId: t9c.id, runId: null, requestSpanId: null, requirementVersion: 1 }
  })
  assert(r9cBad.ok === false && r9cBad.error.includes('需求版本已变化'), '9c 需求版本过期被拒')
  assert(!userTexts(store, t9c.id).includes('基于 v1 的旧指令'), '9c 拒绝后无投递')
  const r9c = await runner.sendFollowUpNow(t9c.id, {
    content: '基于 v3 的新指令', expected: { taskId: t9c.id, runId: null, requestSpanId: null, requirementVersion: 3 }
  })
  assert(r9c.ok === true && r9c.interrupted === undefined, '9c 需求版本匹配：done 目标直接续聊成功')
  await waitFor('9c done', () => userTexts(store, t9c.id).includes('基于 v3 的新指令') && store.get(t9c.id)?.status === 'done' && runner.isIdle() === true)

  // 9d. pendingQuestion 未处置：阻止强发且不误清问卷
  const t9d = store.create({ title: '问卷保护', prompt: 'P', workdir: '', backend: 'b_auto3' })
  store.update(t9d.id, {
    status: 'done', result: '完成', sessionId: 'seed_9d',
    pendingQuestion: {
      questionId: 'q_9d', status: 'pending', title: '选择', description: '请选择', createdAt: Date.now(),
      questions: [{ question: '选择', options: [{ label: 'A', recommended: true }], multiSelect: false, allowCustom: true }]
    },
    pendingFollowUps: [{ id: 'pfu_9d', content: '问卷期间的立即发送', createdAt: Date.now() }]
  })
  const r9d = await runner.sendFollowUpNow(t9d.id, { itemId: 'pfu_9d' })
  assert(r9d.ok === false && r9d.error.includes('待答问题'), '9d pendingQuestion 未处置时阻止强发')
  assert(store.get(t9d.id)?.pendingQuestion?.status === 'pending', '9d 待答问卷保持 pending（未被 cancel 分支误清）')
  assert((store.get(t9d.id)?.pendingFollowUps?.length ?? 0) === 1, '9d 待发送条目原样保留')

  // 9e. 摘队后等待窗口归属被换手：等待后复核失败 → 回插原位、未投递、不误报已发出
  const t9e = store.create({ title: '归属换手', prompt: 'P', workdir: '', backend: 'b_9e' })
  runner.enqueue(store.get(t9e.id))
  await waitFor('9e running', () => store.get(t9e.id)?.status === 'running')
  await waitFor('9e session', () => !!store.get(t9e.id)?.sessionId)
  store.update(t9e.id, { pendingFollowUps: [{ id: 'pfu_9e', content: '排队甲9e', createdAt: Date.now() }] })
  const origCancel9e = runner.cancel.bind(runner)
  runner.cancel = async (id, note) => {
    const r = await origCancel9e(id, note)
    if (r.ok && id === t9e.id) {
      store.update(id, { runId: 'run_hijacked' })
      // 模拟旧回合在窗口内完成收尾（本例专测等待后归属复核，不与超时判定耦合）
      runner.activeRuns.set(id, Promise.resolve())
      runner.activeTurns.set(id, Promise.resolve())
    }
    return r
  }
  const r9e = await runner.sendFollowUpNow(t9e.id, { itemId: 'pfu_9e' })
  runner.cancel = origCancel9e
  assert(r9e.ok === false && r9e.error.includes('误投'), '9e 等待后归属复核失败：拒绝发送防错投')
  const q9e = store.get(t9e.id)?.pendingFollowUps ?? []
  assert(q9e.length === 1 && q9e[0].id === 'pfu_9e' && (q9e[0].lastError ?? '').includes('误投'), '9e 条目回插原队位并带 lastError 留痕')
  assert(!userTexts(store, t9e.id).includes('排队甲9e'), '9e 换手后消息未投递（无 user 事件）')
  assert(runner.removePendingFollowUp(t9e.id, 'pfu_9e').ok === true, '9e 仅尝试取走未被误标已发出（可正常删除）')
  b9e.release()

  // 9e2. 等待窗口内出现待答问卷：等待后复核拦下，不投递
  const t9e2 = store.create({ title: '窗口问卷', prompt: 'P', workdir: '', backend: 'b_9e2' })
  runner.enqueue(store.get(t9e2.id))
  await waitFor('9e2 running', () => store.get(t9e2.id)?.status === 'running')
  await waitFor('9e2 session', () => !!store.get(t9e2.id)?.sessionId)
  store.update(t9e2.id, { pendingFollowUps: [{ id: 'pfu_9e2', content: '窗口问卷9e2', createdAt: Date.now() }] })
  const origCancel9e2 = runner.cancel.bind(runner)
  runner.cancel = async (id, note) => {
    const r = await origCancel9e2(id, note)
    if (r.ok && id === t9e2.id) {
      store.update(id, {
        pendingQuestion: {
          questionId: 'q_9e2', status: 'pending', title: '窗口问卷', description: '请选择', createdAt: Date.now(),
          questions: [{ question: '选择', options: [{ label: 'A', recommended: true }], multiSelect: false, allowCustom: true }]
        }
      })
      runner.activeRuns.set(id, Promise.resolve())
      runner.activeTurns.set(id, Promise.resolve())
    }
    return r
  }
  const r9e2 = await runner.sendFollowUpNow(t9e2.id, { itemId: 'pfu_9e2' })
  runner.cancel = origCancel9e2
  assert(r9e2.ok === false && r9e2.error.includes('待答问卷'), '9e2 等待后出现问卷被拦下不投递')
  assert(!userTexts(store, t9e2.id).includes('窗口问卷9e2'), '9e2 问卷窗口内消息未投递')
  assert((store.get(t9e2.id)?.pendingFollowUps?.length ?? 0) === 1, '9e2 条目回插保留')
  b9e2.release()

  // 9f. 旧回合收尾等待超时：结果未知绝不继续投递——itemId 取走的条目回插原位，正文直发直接失败
  const t9f = store.create({ title: '收尾超时', prompt: 'P', workdir: '', backend: 'b_9f' })
  runner.enqueue(store.get(t9f.id))
  await waitFor('9f running', () => store.get(t9f.id)?.status === 'running')
  await waitFor('9f session', () => !!store.get(t9f.id)?.sessionId)
  store.update(t9f.id, { pendingFollowUps: [{ id: 'pfu_9f', content: '超时回插9f', createdAt: Date.now() }] })
  let releaseHold9f
  const hold9f = new Promise((resolve) => { releaseHold9f = resolve })
  runner.activeRuns.set(t9f.id, hold9f)
  const r9f = await runner.sendFollowUpNow(t9f.id, { itemId: 'pfu_9f' })
  assert(r9f.ok === false && r9f.error.includes('超时'), '9f 旧回合收尾等待超时拒绝继续投递')
  const q9f = store.get(t9f.id)?.pendingFollowUps ?? []
  assert(q9f.length === 1 && q9f[0].id === 'pfu_9f' && (q9f[0].lastError ?? '').includes('超时'), '9f 超时后条目回插原队位带 lastError')
  assert(!userTexts(store, t9f.id).includes('超时回插9f'), '9f 超时后无投递')
  assert(runner.removePendingFollowUp(t9f.id, 'pfu_9f').ok === true, '9f 回插条目可正常删除（未误报已发出）')
  releaseHold9f()

  // 9f2. 正文直发遇收尾超时同样失败，不投递
  const t9f2 = store.create({ title: '收尾超时直发', prompt: 'P', workdir: '', backend: 'b_9f2' })
  runner.enqueue(store.get(t9f2.id))
  await waitFor('9f2 running', () => store.get(t9f2.id)?.status === 'running')
  await waitFor('9f2 session', () => !!store.get(t9f2.id)?.sessionId)
  let releaseHold9f2
  const hold9f2 = new Promise((resolve) => { releaseHold9f2 = resolve })
  runner.activeRuns.set(t9f2.id, hold9f2)
  const r9f2 = await runner.sendFollowUpNow(t9f2.id, { content: '超时直发也不投递' })
  assert(r9f2.ok === false && r9f2.error.includes('超时'), '9f2 正文直发遇收尾超时失败')
  assert(!userTexts(store, t9f2.id).includes('超时直发也不投递'), '9f2 超时直发无投递')
  releaseHold9f2()
  b9f.release()
  b9f2.release()

  // 9g. done 快路径尊重暂停：暂停期间入队不直发、drain 不派发；解除后手动触发 drain 正常派发；
  //     expected 调用在暂停链上被拒
  const t9g = store.create({ title: '暂停快路径', prompt: 'P', workdir: '', backend: 'b_auto3' })
  runner.enqueue(store.get(t9g.id))
  await waitFor('9g done', () => store.get(t9g.id)?.status === 'done')
  await waitFor('9g idle', () => runner.isIdle() === true)
  store.update(t9g.id, { relayControl: 'pause' })
  const add9g = await runner.enqueuePendingFollowUp(t9g.id, '暂停期间的消息')
  assert(add9g.ok === true && add9g.queued === true && add9g.dispatched === undefined, '9g 暂停链上 done 快路径不直发，改入队')
  assert(!userTexts(store, t9g.id).includes('暂停期间的消息'), '9g 暂停期间无投递')
  assert(statusTexts(store, t9g.id).some((t) => t.includes('施工链已暂停或停止')), '9g 快路径拦下留痕说明原因')
  const r9gExpected = await runner.sendFollowUpNow(t9g.id, {
    content: '暂停中停止并发送',
    expected: { taskId: t9g.id, runId: store.get(t9g.id)?.runId ?? null, requestSpanId: store.get(t9g.id)?.requestSpanId ?? null, requirementVersion: 1 }
  })
  assert(r9gExpected.ok === false && r9gExpected.error.includes('暂停或停止'), '9g expected 调用在暂停链上被拒')
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9g.id)
  await sleep(250)
  assert((store.get(t9g.id)?.pendingFollowUps?.length ?? 0) === 1, '9g 暂停期间 drain 不派发，队列保留')
  assert(statusTexts(store, t9g.id).some((t) => t.includes('暂不自动派发')), '9g drain 拦下留痕展示未决项')

  // 9g2. 祖先 pause 拦无自控后继；自身显式 resume 不被链上旧历史暂停影响
  const t9gc = store.create({ title: '无自控后继', prompt: 'P', workdir: '', backend: 'b_auto3', issueId: 'iss_9gc', continuesFrom: t9g.id })
  store.update(t9gc.id, { status: 'done', result: '完成', sessionId: 'seed_9gc' })
  const add9gc = await runner.enqueuePendingFollowUp(t9gc.id, '祖先暂停拦后继快路径')
  assert(add9gc.ok === true && add9gc.queued === true && add9gc.dispatched === undefined, '9g2 祖先 pause 拦无自控后继的 done 快路径')
  const t9gd = store.create({ title: '显式恢复后继', prompt: 'P', workdir: '', backend: 'b_auto3', issueId: 'iss_9gd', continuesFrom: t9g.id })
  store.update(t9gd.id, { status: 'done', result: '完成', sessionId: 'seed_9gd', relayControl: 'resume' })
  const add9gd = await runner.enqueuePendingFollowUp(t9gd.id, '显式恢复后直发')
  assert(add9gd.ok === true && add9gd.dispatched === true, '9g2 自身显式 resume 不被祖先旧 pause 拦（快路径直发）')
  await waitFor('9gd done', () => userTexts(store, t9gd.id).includes('显式恢复后直发') && store.get(t9gd.id)?.status === 'done' && runner.isIdle() === true)

  store.update(t9g.id, { relayControl: undefined })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9g.id)
  await waitFor('9g drained', () => userTexts(store, t9g.id).includes('暂停期间的消息'))
  await waitFor('9g done again', () => store.get(t9g.id)?.status === 'done' && runner.isIdle() === true)

  // 9h. drain 尊重未决外部动作与未送达指导；确认/送达后恢复派发
  const t9hExt = store.create({ title: '外部动作守卫', prompt: 'P', workdir: '', backend: 'b_auto3' })
  runner.enqueue(store.get(t9hExt.id))
  await waitFor('9h ext done', () => store.get(t9hExt.id)?.status === 'done')
  await waitFor('9h ext idle', () => runner.isIdle() === true)
  store.update(t9hExt.id, {
    pendingFollowUps: [{ id: 'pfu_9h_ext', content: '外部动作未决期间的排队', createdAt: Date.now() }],
    relayActions: [{ id: 'act_9h', kind: 'publish', target: 'npm:pkg', scope: 'registry', taskId: t9hExt.id, runId: 'run_9h', at: Date.now(), state: 'inflight' }]
  })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9hExt.id)
  await sleep(250)
  assert((store.get(t9hExt.id)?.pendingFollowUps?.length ?? 0) === 1, '9h 未决外部动作时 drain 不派发')
  assert(statusTexts(store, t9hExt.id).some((t) => t.includes('未决外部动作')), '9h 外部动作拦下留痕')
  store.update(t9hExt.id, { relayActions: [{ id: 'act_9h', kind: 'publish', target: 'npm:pkg', scope: 'registry', taskId: t9hExt.id, runId: 'run_9h', at: Date.now(), state: 'confirmed' }] })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9hExt.id)
  await waitFor('9h ext drained', () => userTexts(store, t9hExt.id).includes('外部动作未决期间的排队'))
  await waitFor('9h ext done', () => store.get(t9hExt.id)?.status === 'done' && runner.isIdle() === true)

  const t9hGuide = store.create({ title: '指导送达守卫', prompt: 'P', workdir: '', backend: 'b_auto3' })
  runner.enqueue(store.get(t9hGuide.id))
  await waitFor('9h guide done', () => store.get(t9hGuide.id)?.status === 'done')
  await waitFor('9h guide idle', () => runner.isIdle() === true)
  store.update(t9hGuide.id, {
    pendingFollowUps: [{ id: 'pfu_9h_guide', content: '指导未送达期间的排队', createdAt: Date.now() }],
    // 多目标更正：目标甲已送达、目标乙仍在队列——任一未送达都拦（不能单人送达视作全送达）
    relayMessages: [{
      id: 'msg_9h', taskId: t9hGuide.id, runId: null, requestSpanId: null, requirementVersion: 1,
      action: 'guide', content: '先补测试再继续', at: Date.now(),
      receipts: [
        { taskId: t9hGuide.id, runId: null, requestSpanId: null, state: 'delivered', at: Date.now() },
        { taskId: 'task_target_b', runId: null, requestSpanId: null, state: 'queued', at: Date.now() }
      ]
    }]
  })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9hGuide.id)
  await sleep(250)
  assert((store.get(t9hGuide.id)?.pendingFollowUps?.length ?? 0) === 1, '9h 多目标更正任一未送达时 drain 不派发')
  assert(statusTexts(store, t9hGuide.id).some((t) => t.includes('未送达的实时指导')), '9h 指导未送达拦下留痕')
  store.update(t9hGuide.id, {
    relayMessages: [{
      id: 'msg_9h', taskId: t9hGuide.id, runId: null, requestSpanId: null, requirementVersion: 1,
      action: 'guide', content: '先补测试再继续', at: Date.now(),
      receipts: [
        { taskId: t9hGuide.id, runId: null, requestSpanId: null, state: 'delivered', at: Date.now() },
        { taskId: 'task_target_b', runId: null, requestSpanId: null, state: 'delivered', at: Date.now() }
      ]
    }]
  })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9hGuide.id)
  await waitFor('9h guide drained', () => userTexts(store, t9hGuide.id).includes('指导未送达期间的排队'))
  await waitFor('9h guide done', () => store.get(t9hGuide.id)?.status === 'done' && runner.isIdle() === true)

  // 9i. done 快路径尊重未送达指导：入队留痕不直发，送达后恢复
  const t9i = store.create({ title: '快路径指导守卫', prompt: 'P', workdir: '', backend: 'b_auto3' })
  runner.enqueue(store.get(t9i.id))
  await waitFor('9i done', () => store.get(t9i.id)?.status === 'done')
  await waitFor('9i idle', () => runner.isIdle() === true)
  store.update(t9i.id, {
    relayMessages: [{
      id: 'msg_9i', taskId: t9i.id, runId: null, requestSpanId: null, requirementVersion: 1,
      action: 'guide', content: '先对齐口径', at: Date.now(),
      receipts: [{ taskId: t9i.id, runId: null, requestSpanId: null, state: 'queued', at: Date.now() }]
    }]
  })
  const add9i = await runner.enqueuePendingFollowUp(t9i.id, '指导未送达不直发')
  assert(add9i.ok === true && add9i.queued === true && add9i.dispatched === undefined, '9i 快路径被未送达指导拦下，改入队')
  assert(!userTexts(store, t9i.id).includes('指导未送达不直发'), '9i 拦下期间无投递')
  assert(statusTexts(store, t9i.id).some((t) => t.includes('未送达的实时指导')), '9i 快路径拦下留痕')
  store.update(t9i.id, {
    relayMessages: [{
      id: 'msg_9i', taskId: t9i.id, runId: null, requestSpanId: null, requirementVersion: 1,
      action: 'guide', content: '先对齐口径', at: Date.now(),
      receipts: [{ taskId: t9i.id, runId: null, requestSpanId: null, state: 'delivered', at: Date.now() }]
    }]
  })
  runner.pendingFollowUps.maybeSchedulePendingFollowUpDrain(t9i.id)
  await waitFor('9i drained', () => userTexts(store, t9i.id).includes('指导未送达不直发'))
  await waitFor('9i done', () => store.get(t9i.id)?.status === 'done' && runner.isIdle() === true)

  // 9j. 发送失败保留原队位与 relay：双条队列取尾条失败 → 原位回插、未误标已发出
  const t9j = store.create({ title: '失败回插队位', prompt: 'P', workdir: '', backend: 'b_auto3' })
  store.update(t9j.id, { status: 'done', result: '完成' })
  store.update(t9j.id, {
    pendingFollowUps: [
      { id: 'pfu_9j_a', content: '队头不动', createdAt: Date.now() },
      { id: 'pfu_9j_b', content: '队尾失败回插', createdAt: Date.now() + 1, relay: true }
    ]
  })
  const r9j = await runner.sendFollowUpNow(t9j.id, { itemId: 'pfu_9j_b' })
  assert(r9j.ok === false && r9j.error === '无会话可恢复', '9j 无会话目标立即发送失败')
  const q9j = store.get(t9j.id)?.pendingFollowUps ?? []
  assert(q9j.length === 2 && q9j[0].id === 'pfu_9j_a' && !q9j[0].lastError, '9j 队头条目原样保留')
  assert(q9j[1].id === 'pfu_9j_b' && q9j[1].relay === true && (q9j[1].lastError ?? '').includes('无会话可恢复'), '9j 失败条目原队位回插，relay 与 lastError 保留')
  assert(runner.removePendingFollowUp(t9j.id, 'pfu_9j_b').ok === true, '9j 失败回插后可正常删除（未被误报已发出）')

  // 9k. expected.requestSpanId 绑定的运行与当前不一致 → 观察跨度失效被拒
  const t9k = store.create({ title: '跨度失效', prompt: 'P', workdir: '', backend: 'b_auto3' })
  store.update(t9k.id, {
    status: 'done', result: '完成', sessionId: 'seed_9k', runId: 'run_9k_now',
    relayMessages: [{
      id: 'msg_9k', taskId: t9k.id, runId: 'run_9k_old', requestSpanId: 'span_9k', requirementVersion: 1,
      action: 'guide', content: '旧跨度的指导', at: Date.now(),
      receipts: [{ taskId: t9k.id, runId: 'run_9k_old', requestSpanId: 'span_9k', state: 'delivered', at: Date.now() }]
    }]
  })
  const r9k = await runner.sendFollowUpNow(t9k.id, {
    content: '旧跨度上的停止并发送',
    expected: { taskId: t9k.id, runId: 'run_9k_now', requestSpanId: 'span_9k', requirementVersion: 1 }
  })
  assert(r9k.ok === false && r9k.error.includes('跨度已失效'), '9k span 绑定的运行与当前不一致被拒')
  assert(!userTexts(store, t9k.id).includes('旧跨度上的停止并发送'), '9k 拒绝后无投递')

  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log('\n== 10. 真实落盘崩溃点与重启对账 ==')
for (const [point, mode, expected, mutation] of [
  ['queued', 'direct', 'queued'],
  ['claimed', 'manual', 'queued'],
  ['sending', 'drain', 'queued'],
  ['bound', 'direct', 'uncertain'],
  ['event', 'manual', 'uncertain'],
  ['tracked', 'drain', 'uncertain'],
  ['accepted', 'direct', 'removed'],
  ['accepted', 'manual', 'uncertain', { content: '同 ID 异正文' }],
  ['accepted', 'drain', 'uncertain', { relay: true }],
  ['accepted', 'drain', 'uncertain', { runId: 'different-run' }],
  ['accepted', 'direct', 'uncertain', { attemptId: 'different-attempt' }],
  ['accepted', 'manual', 'uncertain', { owner: { token: 'different-owner' } }]
]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-restart-'))
  const child = spawnSync(process.execPath, [import.meta.filename, '--pending-crash', dir, point, mode], {
    encoding: 'utf8', timeout: 15000
  })
  assert(child.status === 73, `${mode}/${point} 真实落盘后退出 ${child.stderr}`)
  const store = new TaskStore(dir, { recoverRunning: true })
  const task = store.list()[0]
  const item = task.pendingFollowUps[0]
  const users = store.readEvents(task.id).filter(event => event.kind === 'user')
  const recorded = ['event', 'tracked', 'accepted'].includes(point)
  assert(users.length === Number(recorded) && (!recorded || users[0].execution.runId === item.runId),
    `${point} 用户事件与真实 Run 对应`)
  if (point === 'accepted') {
    assert(item.receipt?.eventId === users[0].eventId && item.receipt?.runId === item.runId &&
      item.receipt?.eventSeq === users[0].seq, '受理凭证绑定落盘用户事件')
  }
  if (mutation) {
    const changed = { ...item, ...mutation }
    if (mutation.owner) changed.owner = { ...item.owner, ...mutation.owner }
    store.update(task.id, { pendingFollowUps: [changed] })
  }
  // 暂停自动派发，先观察恢复后的持久状态。
  store.update(task.id, { relayControl: 'pause' })
  const backend = makeBackend('crash')
  let initialized = false
  let notified = false
  const runner = makeRunner(store, [backend], () => {
    if (!initialized) throw new Error('宿主初始化尚未完成，不可同步回调')
    notified = true
  })
  initialized = true
  // 第一次对账必须由生产构造路径完成，手动调用只验证幂等。
  const queue = store.get(task.id).pendingFollowUps
  const restored = queue?.[0]
  assert((restored?.state ?? 'removed') === expected && (expected !== 'uncertain' || restored.lastError),
    `${mode}/${point} ${JSON.stringify(mutation ?? {})} 对账为 ${expected}`)
  await Promise.resolve()
  if (item.state !== 'queued' && item.state !== 'uncertain') assert(notified, '初始化完成后通知宿主同步恢复结果')
  runner.pendingFollowUps.reconcileAfterRestart()
  const reopened = new TaskStore(dir)
  assert(isDeepStrictEqual(reopened.get(task.id).pendingFollowUps, queue), '重复对账幂等')
  store.update(task.id, { status: 'done', relayControl: undefined })
  runner.maybeSchedulePendingFollowUpDrain(task.id)
  if (expected === 'queued') {
    await waitFor('recovered sent', () => runner.isIdle() && !store.get(task.id).pendingFollowUps)
    assert(userTexts(store, task.id).length === 1, '可靠未发条目只恢复发送一次')
  } else {
    assert(runner.isIdle() && userTexts(store, task.id).length === users.length, '已受理或结果未知时禁止自动重发')
    if (expected === 'removed') {
      const rmAccepted = runner.removePendingFollowUp(task.id, item.id)
      assert(rmAccepted.ok === false && rmAccepted.withdrawal === 'accepted' && rmAccepted.code === 'pending_followup_already_sent', '重启确认已受理条目撤回返回 accepted')
    }
    if (expected === 'uncertain') {
      const rmUncertain = runner.removePendingFollowUp(task.id, item.id)
      assert(rmUncertain.ok === false && rmUncertain.withdrawal === 'uncertain' && store.get(task.id).pendingFollowUps?.some(e => e.id === item.id), '结果未知条目不可删除且保留记录')
      const clrUncertain = runner.removePendingFollowUp(task.id)
      assert(clrUncertain.ok === false && clrUncertain.withdrawal === 'uncertain' && store.get(task.id).pendingFollowUps?.some(e => e.id === item.id), '结果未知条目不可整队清空绕开限制')
      assert(!runner.updatePendingFollowUp(task.id, item.id, '企图编辑未知条目').ok, '结果未知条目不可编辑绕开限制')
      assert(!restored.lastError.includes('或删除'), '不明记录提示不再建议用户通过删除处置')
      if (point === 'event') {
        const retry = await runner.sendFollowUpNow(task.id, { itemId: item.id })
        assert(retry.ok && !store.get(task.id).pendingFollowUps, '明确手动重试使用新尝试并受理')
        await waitFor('manual retry done', () => runner.isIdle())
      }
    }
  }
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log('\n== 11. 活实例、迟到回调和同 ID 竞态 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfu-race-'))
  const store = new TaskStore(dir)
  const backend = makeBackend('race')
  const runner = makeRunner(store, [backend])
  const second = makeRunner(new TaskStore(dir), [backend])
  const original = runner.followUp.bind(runner)
  for (const change of ['content', 'relay', 'attemptId', 'owner', 'runId']) {
    const task = store.create({ title: change, prompt: 'P', workdir: '', backend: 'race' })
    store.update(task.id, { status: 'done', sessionId: 'seed' })
    let release
    const gate = new Promise(resolve => { release = resolve })
    runner.followUp = async (id, content, opts) => {
      const result = await original(id, content, opts)
      await gate
      return result
    }
    const send = runner.enqueuePendingFollowUp(task.id, '竞态')
    const item = await waitFor('accepted', () => {
      const entry = store.get(task.id).pendingFollowUps?.[0]
      return entry?.state === 'accepted' && entry
    })
    second.pendingFollowUps.reconcileAfterRestart()
    const rmLiveSingle = second.removePendingFollowUp(task.id, item.id)
    const rmLiveAll = second.removePendingFollowUp(task.id)
    assert(!second.updatePendingFollowUp(task.id, item.id, '改写').ok &&
      !rmLiveSingle.ok && rmLiveSingle.withdrawal === 'accepted' && rmLiveSingle.code === 'pending_followup_already_sent' &&
      !rmLiveAll.ok && rmLiveAll.withdrawal === 'accepted' &&
      !(await second.sendFollowUpNow(task.id, { itemId: item.id })).ok, '活实例受理期间禁止编辑和清空且撤回返回 accepted')
    const changed = change === 'content' ? { content: '新正文' }
      : change === 'relay' ? { relay: true }
      : change === 'attemptId' ? { attemptId: 'new-attempt' }
      : change === 'owner' ? { owner: { ...item.owner, token: 'new-owner' } }
      : { runId: 'new-run' }
    const replacement = { ...item, ...changed }
    store.update(task.id, { pendingFollowUps: [replacement] })
    release()
    const result = await send
    assert(!result.dispatched && store.get(task.id).pendingFollowUps?.[0][change] === replacement[change],
      `迟到回调不能删除已变化的 ${change}`)
    await waitFor('race idle', () => runner.isIdle())
  }
  const task = store.create({ title: '受理凭证缺失', prompt: 'P', workdir: '', backend: 'race' })
  store.update(task.id, { status: 'done', sessionId: 'seed' })
  runner.followUp = async () => ({ ok: true })
  const result = await runner.enqueuePendingFollowUp(task.id, '无凭证成功')
  assert(result.queued && result.item.state === 'uncertain' && result.item.lastError && !result.item.lastError.includes('或删除'), '单独的 ok:true 不能证明宿主已受理')
  const rmNoReceipt = runner.removePendingFollowUp(task.id, result.item.id)
  assert(rmNoReceipt.ok === false && rmNoReceipt.withdrawal === 'uncertain' && store.get(task.id).pendingFollowUps?.length === 1, '无凭证转 uncertain 后撤回保留记录且返回 uncertain')
  runner.followUp = original
  runner.maybeSchedulePendingFollowUpDrain(task.id)
  assert(runner.isIdle() && !userTexts(store, task.id).length, '缺凭证时禁止自动重发')
  store.update(task.id, { sessionId: undefined })
  const retry = await runner.sendFollowUpNow(task.id, { itemId: result.item.id })
  assert(!retry.ok && store.get(task.id).pendingFollowUps[0].state === 'uncertain', '明确重试被准入拒绝后仍禁止自动重发')

  const race = store.create({ title: '双实例争抢', prompt: 'P', workdir: '', backend: 'race' })
  store.update(race.id, { status: 'done', sessionId: 'seed', pendingFollowUps: [
    { id: 'head', content: '只发一次', createdAt: Date.now() }
  ] })
  runner.maybeSchedulePendingFollowUpDrain(race.id)
  second.maybeSchedulePendingFollowUpDrain(race.id)
  await waitFor('competing drains', () => runner.isIdle() && second.isIdle())
  assert(userTexts(store, race.id).length === 1 && !store.get(race.id).pendingFollowUps, '两个实例同时 drain 只受理一次')

  await second.shutdown()
  await runner.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n✅ smoke-pending-followup 全部通过（${passed} 项断言）`)
