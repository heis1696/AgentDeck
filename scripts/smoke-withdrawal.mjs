// 追问队列三态撤回专项冒烟（removed / accepted / uncertain）：
// 覆盖：事务确认未认领删除、已受理回执与已自动发出（告知走协议取消且不删除）、
// 发送中/凭证不足/回执缺失或被篡改/重启不明（保留记录且禁止编辑/清空绕开限制）、
// 混合队列防部分删除却报整队成功、单条/整队并发竞态、阶段2手动重试与去重恢复、
// 真实进程崩溃点与混合队列重启对账。
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const crashMode = process.argv[2] === '--withdrawal-crash'

if (!crashMode) {
  for (const [src, out] of [
    ['src/main/runner.ts', 'out/wd-runner.cjs'],
    ['src/main/store.ts', 'out/wd-store.cjs'],
    ['src/main/pending-follow-up.ts', 'out/wd-followup.cjs'],
    ['src/main/runner/pending-follow-ups.ts', 'out/wd-pfu.cjs']
  ]) {
    await build({
      entryPoints: [path.join(root, src)],
      outfile: path.join(root, out),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron']
    })
  }
}

const { TaskRunner } = await import(pathToFileURL(path.join(root, 'out/wd-runner.cjs')).href)
const { TaskStore, migrateTaskRecord } = await import(pathToFileURL(path.join(root, 'out/wd-store.cjs')).href)
const { followUpEventId, followUpFingerprint } = await import(pathToFileURL(path.join(root, 'out/wd-followup.cjs')).href)
const { PendingFollowUps } = await import(pathToFileURL(path.join(root, 'out/wd-pfu.cjs')).href)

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

function makeBackend(tag, opts = {}) {
  const { sendDelayMs = 30, holdSend = false } = opts
  const log = { starts: [], sends: [] }
  let seq = 0
  let releaseSend
  const sendGate = new Promise((resolve) => { releaseSend = resolve })
  const backend = {
    id: tag,
    label: tag,
    supportsResume: true,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, turn, resumeSessionId }) {
      log.starts.push({ prompt, resumeSessionId })
      const sessionId = `${tag}_s${++seq}`
      const session = {
        sessionId,
        turnScoped: true,
        async send(content, nextTurn) {
          log.sends.push(content)
          if (holdSend) await sendGate
          await sleep(sendDelayMs)
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, nextTurn)
          events.onTurnEnd({ response: 'ok', ok: true }, nextTurn)
        },
        async stop() {},
        async close() {},
        async detach() {}
      }
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'first' }, turn)
        events.onTurnEnd({ response: 'first', ok: true }, turn)
      }, 0)
      return session
    }
  }
  return { backend, log, releaseSend: () => releaseSend() }
}

function makeRunner(store, backends, onTaskChanged = () => {}) {
  return new TaskRunner(
    store,
    new Map(backends.map((b) => [b.backend.id, b.backend])),
    () => ({ concurrency: 3, mode: 'yolo', notify: false, maxRetryAttempts: 0 }),
    onTaskChanged
  )
}

const userTexts = (store, id) => store.readEvents(id, 0).filter((e) => e.kind === 'user').map((e) => e.text)

function makeAcceptedWithReceipt(store, taskId, itemId, content, opts = {}) {
  const owner = {
    pid: opts.pid ?? process.pid + 90_000,
    instance: opts.instance ?? (process.platform === 'win32' ? '133999999999999999' : '11111111-1111-1111-1111-111111111111:1'),
    token: opts.token ?? `tok_${itemId}`,
    leaseExpiresAt: Date.now() + 30_000
  }
  const runId = opts.runId ?? `run_${itemId}`
  const attemptId = opts.attemptId ?? `att_${itemId}`
  const relay = opts.relay === true ? true : undefined
  const fingerprint = followUpFingerprint(taskId, { content, relay })
  const baseItem = {
    id: itemId,
    content,
    createdAt: Date.now(),
    state: 'accepted',
    attemptId,
    fingerprint,
    owner,
    runId,
    ...(relay ? { relay } : {})
  }
  const eventId = followUpEventId(baseItem, runId)
  const event = store.appendEvent(taskId, {
    eventId,
    ts: Date.now(),
    kind: 'user',
    text: content,
    execution: { runId }
  })
  return {
    ...baseItem,
    receipt: { runId, eventId: event.eventId, eventSeq: event.seq }
  }
}

// 崩溃子进程入口：真实写入索引/JSONL 后强退（绕过 shutdown 与 finally）
if (crashMode) {
  const [, , , dir, scenario, point] = process.argv
  const store = new TaskStore(dir)
  const backend = makeBackend('wd_crash')
  const runner = makeRunner(store, [backend])
  const task = store.create({ title: '崩溃三态测试', prompt: 'P', workdir: '', backend: 'wd_crash' })
  store.update(task.id, { status: 'done', sessionId: 'seed' })

  if (scenario === 'mixed-accepted-queued') {
    store.update(task.id, {
      pendingFollowUps: [
        { id: 'pfu_head', content: '混合队头已受理', createdAt: Date.now() },
        { id: 'pfu_tail', content: '混合队尾未认领', createdAt: Date.now() + 1 }
      ]
    })
  } else if (scenario === 'mixed-bound-queued') {
    store.update(task.id, {
      pendingFollowUps: [
        { id: 'pfu_head', content: '混合队头绑定中断', createdAt: Date.now() },
        { id: 'pfu_tail', content: '混合队尾未认领', createdAt: Date.now() + 1 }
      ]
    })
  } else {
    store.update(task.id, {
      pendingFollowUps: [{ id: 'pfu_single', content: '崩溃单条', createdAt: Date.now() }]
    })
  }

  const origTx = store.transaction.bind(store)
  store.transaction = (action) => {
    const result = origTx(action)
    const item = store.get(task.id)?.pendingFollowUps?.[0]
    if (item && (point === 'bound' ? item.state === 'sending' && item.runId : item.state === point)) {
      process.exit(73)
    }
    return result
  }
  const origTrackMap = runner.trackMap.bind(runner)
  runner.trackMap = (...args) => {
    if (point === 'event') process.exit(73)
    const tracked = origTrackMap(...args)
    if (point === 'tracked') process.exit(73)
    return tracked
  }

  runner.maybeSchedulePendingFollowUpDrain(task.id)
  await waitFor('crash trigger', () => false, 5000)
}

// =====================================================================
console.log('\n== 1. 三态撤回基础矩阵（removed / accepted / uncertain）与凭证核验 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-basic-'))
  try {
    const store = new TaskStore(dir)
    const b = makeBackend('wd_b1')
    const runner = makeRunner(store, [b])

    // 1a. 不存在任务 & 空队列幂等
    const missingTask = runner.removePendingFollowUp('task_not_exist')
    assert(missingTask.ok === false && missingTask.withdrawal === undefined, '任务不存在返回 ok:false 且不返回撤回态')

    const t = store.create({ title: '三态基线', prompt: 'P', workdir: '', backend: 'wd_b1' })
    const emptyClear = runner.removePendingFollowUp(t.id)
    assert(emptyClear.ok === true && emptyClear.withdrawal === 'removed', '空队列清空幂等返回 ok:true / removed')

    const missingItem = runner.removePendingFollowUp(t.id, 'pfu_missing')
    assert(missingItem.ok === false && missingItem.code === 'pending_followup_not_found' && missingItem.withdrawal === 'uncertain', '不存在条目保持 pending_followup_not_found 码')

    // 1b. 旧格式缺省 state=undefined 与显式 state=queued 均可确认未认领删除
    store.update(t.id, {
      pendingFollowUps: [
        { id: 'pfu_legacy', content: '旧格式未认领', createdAt: Date.now() },
        { id: 'pfu_explicit', content: '显式queued', state: 'queued', createdAt: Date.now() + 1 }
      ]
    })
    const rmLegacy = runner.removePendingFollowUp(t.id, 'pfu_legacy')
    assert(rmLegacy.ok === true && rmLegacy.withdrawal === 'removed', '旧格式缺省 state 删除返回 ok:true / removed')
    assert(runner.removePendingFollowUp(t.id, 'pfu_legacy').code === 'pending_followup_not_found', '已删除的未认领条目再次删除报 pending_followup_not_found')
    const clearQueued = runner.removePendingFollowUp(t.id)
    assert(clearQueued.ok === true && clearQueued.withdrawal === 'removed' && store.get(t.id).pendingFollowUps === undefined, '全未认领整队清空返回 ok:true / removed')

    // 1c. 已受理且有合法回执与事件：不可删除/编辑/清空，告知走协议取消
    const acceptedItem = makeAcceptedWithReceipt(store, t.id, 'pfu_acc_ok', '已受理消息')
    store.update(t.id, { pendingFollowUps: [acceptedItem] })
    const rmAccepted = runner.removePendingFollowUp(t.id, acceptedItem.id)
    assert(rmAccepted.ok === false && rmAccepted.withdrawal === 'accepted' && rmAccepted.code === 'pending_followup_already_sent', '已受理有回执单条撤回返回 ok:false / accepted')
    assert(rmAccepted.error.includes('协议取消') && !rmAccepted.error.includes('重试或删除'), 'accepted 报错只告知走协议取消')
    assert(store.get(t.id).pendingFollowUps?.length === 1, 'accepted 记录保留在队列中')
    assert(!runner.updatePendingFollowUp(t.id, acceptedItem.id, '篡改已受理').ok, 'accepted 条目禁止编辑')
    const clrAccepted = runner.removePendingFollowUp(t.id)
    assert(clrAccepted.ok === false && clrAccepted.withdrawal === 'accepted' && store.get(t.id).pendingFollowUps?.length === 1, 'accepted 条目禁止整队清空')

    // 1d. 发送中（claimed / sending / 已写事件但未落回执）一律保留记录并 ok:false / uncertain
    const dirtyOwner = { pid: process.pid, instance: acceptedItem.owner.instance, token: 'tok_inf' }
    const fpSending = followUpFingerprint(t.id, { content: '发送中消息' })
    const partialEvent = store.appendEvent(t.id, {
      eventId: followUpEventId({ id: 'pfu_sending_ev', attemptId: 'att_s', fingerprint: fpSending, owner: dirtyOwner }, 'run_partial'),
      ts: Date.now(),
      kind: 'user',
      text: '发送中消息',
      execution: { runId: 'run_partial' }
    })
    for (const badState of [
      { id: 'pfu_claimed', content: '认领中', createdAt: Date.now(), state: 'claimed', attemptId: 'att_c', fingerprint: followUpFingerprint(t.id, { content: '认领中' }), owner: dirtyOwner },
      { id: 'pfu_sending', content: '发送中', createdAt: Date.now(), state: 'sending', attemptId: 'att_s0', fingerprint: followUpFingerprint(t.id, { content: '发送中' }), owner: dirtyOwner, runId: 'run_s0' },
      { id: 'pfu_sending_ev', content: '发送中消息', createdAt: Date.now(), state: 'sending', attemptId: 'att_s', fingerprint: fpSending, owner: dirtyOwner, runId: partialEvent.execution.runId }
    ]) {
      store.update(t.id, { pendingFollowUps: [badState] })
      const rm = runner.removePendingFollowUp(t.id, badState.id)
      assert(rm.ok === false && rm.withdrawal === 'uncertain' && !rm.error.includes('或删除'), `${badState.id} (${badState.state}) 撤回返回 ok:false / uncertain`)
      assert(store.get(t.id).pendingFollowUps?.[0]?.id === badState.id, `${badState.id} 记录被完整保留`)
      assert(!runner.updatePendingFollowUp(t.id, badState.id, '改写').ok, `${badState.id} 禁止编辑`)
    }

    // 1e. 证据不足（accepted 缺回执 / 回执 runId 不符 / 事件文本被改 / fingerprint 不符 / queued 带脏凭证）
    const noReceipt = { ...acceptedItem, id: 'pfu_no_rec', receipt: undefined }
    const wrongSeq = { ...acceptedItem, id: 'pfu_bad_seq', receipt: { ...acceptedItem.receipt, eventSeq: 99999 } }
    const tamperedContent = { ...acceptedItem, id: 'pfu_tamper_txt', content: '篡改正文' }
    const tamperedFp = { ...acceptedItem, id: 'pfu_tamper_fp', fingerprint: createHash('sha256').update('bad').digest('hex') }
    const dirtyQueued = { id: 'pfu_dirty_q', content: '脏排队', createdAt: Date.now(), state: 'queued', attemptId: 'att_dirty' }
    for (const suspect of [noReceipt, wrongSeq, tamperedContent, tamperedFp, dirtyQueued]) {
      store.update(t.id, { pendingFollowUps: [suspect] })
      const rm = runner.removePendingFollowUp(t.id, suspect.id)
      assert(rm.ok === false && rm.withdrawal === 'uncertain', `证据不足 ${suspect.id} 返回 ok:false / uncertain`)
      assert(store.get(t.id).pendingFollowUps?.[0]?.id === suspect.id, `证据不足 ${suspect.id} 记录保留`)
      assert(!runner.updatePendingFollowUp(t.id, suspect.id, '改写脏记录').ok, `证据不足 ${suspect.id} 不可编辑`)
    }

    // 1f. 迁移归一化：缺失 receipt 的 accepted 与带凭证的 queued 归为 uncertain，且文案不建议删除
    const migrated = migrateTaskRecord({
      id: 't_norm',
      title: 'T',
      prompt: 'P',
      workdir: '',
      backend: 'wd_b1',
      status: 'done',
      createdAt: 1,
      eventCount: 0,
      pendingFollowUps: [
        { id: 'n1', content: '无回执accepted', createdAt: 1, state: 'accepted', attemptId: 'a1', fingerprint: 'a'.repeat(64), owner: dirtyOwner },
        { id: 'n2', content: '带凭证queued', createdAt: 2, state: 'queued', attemptId: 'a2' }
      ]
    })
    assert(
      migrated.pendingFollowUps?.every((e) => e.state === 'uncertain' && e.lastError && !e.lastError.includes('或删除')),
      'normalizePendingFollowUps 将不完整 accepted 与脏 queued 归为 uncertain 且不建议删除'
    )

    // 1g. dirtyQueued 不能被自动 drain 误发，但允许显式手动重试（失败保留 uncertain，成功受理移除）
    store.update(t.id, { status: 'done', pendingFollowUps: [dirtyQueued] })
    runner.maybeSchedulePendingFollowUpDrain(t.id)
    await sleep(200)
    assert(store.get(t.id).pendingFollowUps?.[0]?.id === dirtyQueued.id, '脏 queued 绝不被自动 drain 派发')

    const retryFail = await runner.sendFollowUpNow(t.id, { itemId: dirtyQueued.id })
    assert(retryFail.ok === false && store.get(t.id).pendingFollowUps?.[0]?.state === 'uncertain', '脏 queued 显式重试被拒后保持 uncertain（绝不退回 queued）')
    assert(runner.removePendingFollowUp(t.id, dirtyQueued.id).withdrawal === 'uncertain', '手动重试失败后仍不可通过删除绕开')

    store.update(t.id, { sessionId: 'seed_ok' })
    const retryOk = await runner.sendFollowUpNow(t.id, { itemId: dirtyQueued.id })
    assert(retryOk.ok === true && !store.get(t.id).pendingFollowUps, '阶段2显式手动重试成功受理后移出队列')
    await waitFor('1g done', () => runner.isIdle())
    const rmAfterRetry = runner.removePendingFollowUp(t.id, dirtyQueued.id)
    assert(rmAfterRetry.ok === false && rmAfterRetry.withdrawal === 'accepted' && rmAfterRetry.code === 'pending_followup_already_sent', '手动重试受理后再次撤回返回 accepted + already_sent')

    await runner.shutdown()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// =====================================================================
console.log('\n== 2. 批量混合队列撤回：禁止部分删除却报整队成功 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-mixed-'))
  try {
    const store = new TaskStore(dir)
    const b = makeBackend('wd_mix')
    const runner = makeRunner(store, [b])
    const t = store.create({ title: '混合队列', prompt: 'P', workdir: '', backend: 'wd_mix' })
    const acc = makeAcceptedWithReceipt(store, t.id, 'mix_acc', '已受理条')
    const unc = { id: 'mix_unc', content: '不明条', createdAt: Date.now() + 1, state: 'uncertain', lastError: '结果不明' }
    const snd = { id: 'mix_snd', content: '发送中条', createdAt: Date.now() + 2, state: 'sending', attemptId: 'att_m', fingerprint: followUpFingerprint(t.id, { content: '发送中条' }), owner: { pid: process.pid, instance: acc.owner.instance, token: 'tok_m' } }
    const q1 = { id: 'mix_q1', content: '排队一', createdAt: Date.now() + 3, state: 'queued' }
    const q2 = { id: 'mix_q2', content: '排队二', createdAt: Date.now() + 4, state: 'queued' }

    // 2a. [queued, accepted] 整队清空：原子拒绝 + accepted，不得部分删除 q1
    store.update(t.id, { pendingFollowUps: [q1, acc, q2] })
    const clrQA = runner.removePendingFollowUp(t.id)
    assert(clrQA.ok === false && clrQA.withdrawal === 'accepted' && clrQA.code === 'pending_followup_already_sent', '混合 [queued, accepted] 清空返回 ok:false / accepted')
    assert(store.get(t.id).pendingFollowUps?.length === 3, '混合 [queued, accepted] 清空原子保留全部 3 条（绝不部分删除）')
    const rmQ1 = runner.removePendingFollowUp(t.id, q1.id)
    assert(rmQ1.ok === true && rmQ1.withdrawal === 'removed', '混合队列中单条移除未认领 q1 返回 removed')
    assert(store.get(t.id).pendingFollowUps?.map((x) => x.id).join(',') === 'mix_acc,mix_q2', '仅 q1 被移除，acc 与 q2 保留')

    // 2b. [queued, uncertain] 整队清空：原子拒绝 + uncertain
    store.update(t.id, { pendingFollowUps: [q1, unc, q2] })
    const clrQU = runner.removePendingFollowUp(t.id)
    assert(clrQU.ok === false && clrQU.withdrawal === 'uncertain', '混合 [queued, uncertain] 清空返回 ok:false / uncertain')
    assert(store.get(t.id).pendingFollowUps?.length === 3, '混合 [queued, uncertain] 清空原子保留全部 3 条')

    // 2c. [accepted, uncertain] 与 [sending, accepted] 整队清空：保守返回 uncertain
    store.update(t.id, { pendingFollowUps: [acc, unc] })
    const clrAU = runner.removePendingFollowUp(t.id)
    assert(clrAU.ok === false && clrAU.withdrawal === 'uncertain' && clrAU.error.includes('协议取消'), '混合 [accepted, uncertain] 保守返回 uncertain 且提示含协议取消')
    assert(store.get(t.id).pendingFollowUps?.length === 2, '混合 [accepted, uncertain] 保留全部 2 条')

    store.update(t.id, { pendingFollowUps: [snd, acc, q1] })
    const clrSAQ = runner.removePendingFollowUp(t.id)
    assert(clrSAQ.ok === false && clrSAQ.withdrawal === 'uncertain' && store.get(t.id).pendingFollowUps?.length === 3, '混合 [sending, accepted, queued] 整队清空原子拒绝返回 uncertain')

    await runner.shutdown()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// =====================================================================
console.log('\n== 3. 并发竞态与事务写失败保护 ==')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-race-'))
  try {
    const store = new TaskStore(dir)
    const b = makeBackend('wd_race', { holdSend: true })
    const runner = makeRunner(store, [b])
    const second = makeRunner(new TaskStore(dir), [b])

    // 3a. 先撤回后 drain：撤回赢则 drain 认领失败，消息绝不发出
    const tWinRm = store.create({ title: '撤回先于drain', prompt: 'P', workdir: '', backend: 'wd_race' })
    store.update(tWinRm.id, { status: 'done', sessionId: 'seed_w1', pendingFollowUps: [{ id: 'pfu_w1', content: '将被撤回', createdAt: Date.now() }] })
    const rmFirst = runner.removePendingFollowUp(tWinRm.id, 'pfu_w1')
    assert(rmFirst.ok === true && rmFirst.withdrawal === 'removed', '先撤回返回 removed')
    runner.maybeSchedulePendingFollowUpDrain(tWinRm.id)
    await sleep(150)
    assert(userTexts(store, tWinRm.id).length === 0 && runner.isIdle(), '撤回后 drain 不得再发送该消息')
    assert(runner.removePendingFollowUp(tWinRm.id, 'pfu_w1').code === 'pending_followup_not_found', '已撤回条目再次撤回返回 not_found（非 already_sent）')

    // 3b. 先 claim/sending 后撤回（单条与整队）：返回 uncertain 且保留记录，发送完成后再删返回 accepted
    const tClaimRace = store.create({ title: '认领先于撤回', prompt: 'P', workdir: '', backend: 'wd_race' })
    store.update(tClaimRace.id, {
      status: 'done',
      sessionId: 'seed_w2',
      pendingFollowUps: [
        { id: 'pfu_c1', content: '队头竞争', createdAt: Date.now() },
        { id: 'pfu_c2', content: '队尾跟随', createdAt: Date.now() + 1 }
      ]
    })
    const origFollowUp = runner.followUp.bind(runner)
    let releaseGate
    const gate = new Promise((r) => { releaseGate = r })
    let enteredSending
    const atSending = new Promise((r) => { enteredSending = r })
    runner.followUp = async (id, content, opts) => {
      if (id === tClaimRace.id) {
        enteredSending()
        await gate
      }
      return origFollowUp(id, content, opts)
    }
    runner.maybeSchedulePendingFollowUpDrain(tClaimRace.id)
    await atSending
    const rmDuringSend = second.removePendingFollowUp(tClaimRace.id, 'pfu_c1')
    const clrDuringSend = second.removePendingFollowUp(tClaimRace.id)
    assert(rmDuringSend.ok === false && rmDuringSend.withdrawal === 'uncertain', '发送前/发送中单条撤回返回 uncertain')
    assert(clrDuringSend.ok === false && clrDuringSend.withdrawal === 'uncertain' && store.get(tClaimRace.id).pendingFollowUps?.length === 2, '发送中整队清空原子拒绝并保留队列')
    // 注意：虽然 pfu_c1 在发送中，但 pfu_c2 仍为干净未认领，可单条撤回以防发送完第一条后自动发出第二条
    const rmTail = second.removePendingFollowUp(tClaimRace.id, 'pfu_c2')
    assert(rmTail.ok === true && rmTail.withdrawal === 'removed', '单条撤回未认领队尾不受队头 sending 阻断')

    runner.followUp = origFollowUp
    releaseGate()
    b.releaseSend()
    await waitFor('claim race drained', () => runner.isIdle() && !store.get(tClaimRace.id).pendingFollowUps)
    assert(userTexts(store, tClaimRace.id).join(',') === '队头竞争', '队头正常发送完成且已撤回的队尾未发送')
    const rmDone = runner.removePendingFollowUp(tClaimRace.id, 'pfu_c1')
    assert(rmDone.ok === false && rmDone.withdrawal === 'accepted' && rmDone.code === 'pending_followup_already_sent', '发送完成后再删队头返回 accepted')

    // 3c. 事务更新失败（tx.update 返回 undefined）防御：绝不误报 ok:true / removed
    const tFailTx = store.create({ title: '事务落盘失败', prompt: 'P', workdir: '', backend: 'wd_race' })
    store.update(tFailTx.id, { pendingFollowUps: [{ id: 'pfu_tx', content: '落盘失败测试', createdAt: Date.now() }] })
    const origStoreTx = store.transaction.bind(store)
    store.transaction = (action) => origStoreTx((tx) => action({
      ...tx,
      update: () => undefined
    }))
    const rmTxFail = runner.removePendingFollowUp(tFailTx.id, 'pfu_tx')
    const clrTxFail = runner.removePendingFollowUp(tFailTx.id)
    store.transaction = origStoreTx
    assert(rmTxFail.ok === false && rmTxFail.withdrawal === 'uncertain', '事务写失败时单条撤回绝不报 removed')
    assert(clrTxFail.ok === false && clrTxFail.withdrawal === 'uncertain', '事务写失败时整队清空绝不报 removed')
    assert(store.get(tFailTx.id).pendingFollowUps?.length === 1, '事务写失败后条目仍在')

    await second.shutdown()
    await runner.shutdown()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// =====================================================================
console.log('\n== 4. 真实崩溃点与混合队列重启对账矩阵 ==')
{
  const cases = [
    ['single', 'claimed', 'queued', 'removed'],
    ['single', 'sending', 'queued', 'removed'],
    ['single', 'bound', 'uncertain', 'uncertain'],
    ['single', 'event', 'uncertain', 'uncertain'],
    ['single', 'tracked', 'uncertain', 'uncertain'],
    ['single', 'accepted', 'removed', 'accepted'],
    ['mixed-accepted-queued', 'accepted', 'queued', 'mixed-acc-q'],
    ['mixed-bound-queued', 'bound', 'uncertain', 'mixed-bnd-q']
  ]
  for (const [scenario, point, expectedHead, expectAction] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-restart-'))
    try {
      const child = spawnSync(process.execPath, [import.meta.filename, '--withdrawal-crash', dir, scenario, point], {
        encoding: 'utf8',
        timeout: 15_000
      })
      assert(child.status === 73, `${scenario}/${point} 真实崩溃退出 (status=${child.status}) ${child.stderr}`)

      // 未跑生产恢复对账前：直接对副本读盘快照，claimed/sending/bound/event/tracked 一律不得被直接删除
      const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-raw-'))
      try {
        fs.cpSync(dir, rawDir, { recursive: true })
        const rawStore = new TaskStore(rawDir, { recoverRunning: true })
        const rawTask = rawStore.list()[0]
        const rawHead = rawTask.pendingFollowUps[0]
        const preReconcile = new PendingFollowUps({
          store: rawStore,
          taskScopes: { of: () => ({}), peek: () => undefined },
          pipeline: { begin: () => {}, end: () => {}, has: () => false },
          isShuttingDown: () => false,
          pushTask: () => {},
          note: () => {},
          enforceMeetingGuard: () => true,
          backendOf: () => undefined,
          liveSessionId: () => undefined,
          activeRunOf: () => undefined,
          activeTurnOf: () => undefined,
          followUp: async () => ({ ok: false }),
          followUpInternal: async () => ({ ok: false }),
          cancel: async () => ({ ok: false })
        })
        const preRm = preReconcile.removePendingFollowUp(rawTask.id, rawHead.id)
        const expectedPre = point === 'accepted' ? 'accepted' : 'uncertain'
        assert(preRm.ok === false && preRm.withdrawal === expectedPre, `${scenario}/${point} 未对账前撤回返回 ${expectedPre}`)
        assert(rawStore.get(rawTask.id).pendingFollowUps?.some((e) => e.id === rawHead.id), `${scenario}/${point} 未对账前记录保留`)
      } finally {
        fs.rmSync(rawDir, { recursive: true, force: true })
      }

      // 生产构造路径对账验证
      const store = new TaskStore(dir, { recoverRunning: true })
      const task = store.list()[0]
      const rawHead = task.pendingFollowUps[0]
      store.update(task.id, { relayControl: 'pause' })
      const runner = makeRunner(store, [makeBackend('wd_crash')])
      const afterQueue = store.get(task.id).pendingFollowUps ?? []
      const actualHeadState = afterQueue.length === 0 ? 'removed' : (afterQueue[0].state ?? 'queued')
      assert(actualHeadState === expectedHead, `${scenario}/${point} 重启对账队头=${expectedHead}`)

      if (expectAction === 'removed') {
        const rm = runner.removePendingFollowUp(task.id, rawHead.id)
        assert(rm.ok === true && rm.withdrawal === 'removed' && !store.get(task.id).pendingFollowUps, `${scenario}/${point} 认领前崩溃恢复排队后可撤回 (removed)`)
      } else if (expectAction === 'uncertain') {
        const rm = runner.removePendingFollowUp(task.id, rawHead.id)
        const clr = runner.removePendingFollowUp(task.id)
        assert(rm.ok === false && rm.withdrawal === 'uncertain' && clr.ok === false && clr.withdrawal === 'uncertain', `${scenario}/${point} 崩溃结果不明不可删不可清空 (uncertain)`)
        assert(!runner.updatePendingFollowUp(task.id, rawHead.id, '绕开编辑').ok, `${scenario}/${point} 不可编辑绕开`)
        assert(store.get(task.id).pendingFollowUps?.length === 1, `${scenario}/${point} 记录保留`)
      } else if (expectAction === 'accepted') {
        const rm = runner.removePendingFollowUp(task.id, rawHead.id)
        assert(rm.ok === false && rm.withdrawal === 'accepted' && rm.code === 'pending_followup_already_sent', `${scenario}/${point} 重启确认已受理后撤回返回 accepted + already_sent`)
      } else if (expectAction === 'mixed-acc-q') {
        assert(afterQueue.length === 1 && afterQueue[0].id === 'pfu_tail', 'mixed-accepted-queued 重启移除已受理队头并保留未认领队尾')
        const rmHead = runner.removePendingFollowUp(task.id, 'pfu_head')
        assert(rmHead.ok === false && rmHead.withdrawal === 'accepted' && rmHead.code === 'pending_followup_already_sent', 'mixed-accepted-queued 已受理队头撤回返回 accepted')
        const rmTail = runner.removePendingFollowUp(task.id, 'pfu_tail')
        assert(rmTail.ok === true && rmTail.withdrawal === 'removed', 'mixed-accepted-queued 未认领队尾可单条撤回')
      } else if (expectAction === 'mixed-bnd-q') {
        assert(afterQueue.length === 2 && afterQueue[0].state === 'uncertain' && (afterQueue[1].state === undefined || afterQueue[1].state === 'queued'), 'mixed-bound-queued 队头转 uncertain、队尾保持 queued')
        const clr = runner.removePendingFollowUp(task.id)
        assert(clr.ok === false && clr.withdrawal === 'uncertain' && store.get(task.id).pendingFollowUps?.length === 2, 'mixed-bound-queued 整队清空原子拒绝并保留两条')
        const rmHead = runner.removePendingFollowUp(task.id, 'pfu_head')
        assert(rmHead.ok === false && rmHead.withdrawal === 'uncertain', 'mixed-bound-queued 队头单条撤回返回 uncertain')
        const rmTail = runner.removePendingFollowUp(task.id, 'pfu_tail')
        assert(rmTail.ok === true && rmTail.withdrawal === 'removed' && store.get(task.id).pendingFollowUps?.length === 1, 'mixed-bound-queued 队尾可单条撤回，队头仍保留')
      }

      await runner.shutdown()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // owner 状态不明（如跨机/伪造无效 instance）导致重启无法判断死活：reconcileAfterRestart 不误改写，撤回保留记录返回 uncertain
  const dirUnk = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-unk-'))
  try {
    const store = new TaskStore(dirUnk)
    const t = store.create({ title: 'owner未知', prompt: 'P', workdir: '', backend: 'wd_unk' })
    const fp = followUpFingerprint(t.id, { content: '未知owner发送中' })
    store.update(t.id, {
      status: 'failed',
      pendingFollowUps: [{
        id: 'pfu_unk_owner',
        content: '未知owner发送中',
        createdAt: Date.now(),
        state: 'sending',
        attemptId: 'att_unk',
        fingerprint: fp,
        owner: { pid: process.pid + 50_000, instance: 'corrupt-instance', token: 'tok_unk' }
      }]
    })
    const runner = makeRunner(store, [makeBackend('wd_unk')])
    const itemAfter = store.get(t.id).pendingFollowUps?.[0]
    assert(itemAfter?.state === 'sending', 'owner 状态不明时不越权改写')
    const rmUnk = runner.removePendingFollowUp(t.id, 'pfu_unk_owner')
    const clrUnk = runner.removePendingFollowUp(t.id)
    assert(rmUnk.ok === false && rmUnk.withdrawal === 'uncertain' && clrUnk.ok === false && clrUnk.withdrawal === 'uncertain', 'owner 不明时单条/清空均返回 uncertain 且保留记录')
    assert(store.get(t.id).pendingFollowUps?.length === 1, 'owner 不明记录保留在队列')
    await runner.shutdown()
  } finally {
    fs.rmSync(dirUnk, { recursive: true, force: true })
  }
}

console.log(`\n✅ smoke-withdrawal 全部通过（${passed} 项断言）`)
