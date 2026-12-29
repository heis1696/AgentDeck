// 冒烟：zcode 后台任务回调回合（子单 B）——CLI 自挂后台任务期间不判完成，回调后续跑收尾
// [0] 台账纯函数面（zcode-background.ts esbuild 直连）：载荷识别（Bash 族 + Subagent +
//     Workflow）/ 终态分类（含 timed_out/spawn_error）/ 兜底正则（4 种文案）/ 回调回合
//     识别 OR 条件 / 环境变量覆盖 / 登记移除 / 进展指纹与 lastActivityAt / 等待快照投影
// [1] bg-callback      : 等待期不判完成不发 final；回调后收尾一次，response 是回调内容
// [2] bg-multi         : 两任务两回调 + 回调里再起新任务，仍只收尾一次
// [3] bg-delegate      : 委派标记跨回合段累加（原回合的 <delegate> 不丢）
// [4] bg-wait-send     : 等待期追问直发（不走 15 秒串行化），回调照常收尾
// [5] bg-callback-active-send : 回调进行中追问 → 先 stop 再发；被中断回调段不发 final
// [6] bg-wait-cap      : 等待总上限到点按 capped（ok=false + 未确认状态行 + 零 cancelBackgroundTask + 零伪造 final）结束
// [7] bg-then-exit     : 等待期进程退出 → ok=false 收尾一次
// [8] keepalive        : 等待期 onHeartbeat 被持续调用（runner 空转看门狗续命）
// [9] bg-timed-out           : timed_out 协议枚举按终态移除，回调正常收尾
// [10] bg-pre-turn-end-race  : 回合终态前瞬间完成的任务 → 宽限窗接住稍后的回调回合
// [11] bg-subagent-workflow  : SubagentSpawned/Stopped 与 DynamicWorkflowRunProgress 全程追踪
// [12] bg-stale-orphan       : 静默跨过静默阈值仅标 quiet/stalled（零取消/不收尾），仅总上限 capped 输出 ok=false
// [13] bg-stale-progress-refresh: 持续推进输出的任务不被误判停滞，回调正常收尾
// [14] bg-manual-complete    : completeBackgroundWait 跳过等待（显式人工裁决：取消残留 + 快照归 null + 立刻收尾）
// [15] bg-cancelled-no-callback: 取消后 CLI 永不发回调 → 排水窗到点自动 ok:true 收尾
// [16] bg-query-running-capped : 同实例 backgroundBashOutput 证实 running 时静默仍推进 stalled，capped 报仍在运行/被预算截断且零取消
// [17] bg-late-tool-reg        : 成功终态先于后台登记（乱序帧序）→ 迟到的同 turnId 工具结果穿过旧帧过滤补登记 → 回调回合结果交付
// [18] bg-late-session-reg     : 同 [17] 但迟到登记只经 session.updated；窗口到点转正式等待态，迟到的回调仍被接住
// [19] bg-late-window-expire   : 有「后台启动迹象」但窗口内无登记无回调 → 到点按首回合原结果及时收口、不多等
// [20] bg-fail-no-window       : 失败终态不开迟到登记窗口，立即按错误收口
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')

const adapterOut = path.join(root, 'out', 'smoke-zcode-background-adapter.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile: adapterOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const ledgerOut = path.join(root, 'out', 'smoke-zcode-background-ledger.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode-background.ts')],
  outfile: ledgerOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { createZcodeBackend } = await import(pathToFileURL(adapterOut).href)
const bg = await import(pathToFileURL(ledgerOut).href)

const fixture = path.join(root, 'scripts', 'fixtures', 'fake-zcode-app-server.mjs')
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zbg-'))

// 迟到登记窗口专用仿真服务端（本 smoke 运行时生成到临时目录，不改动共享 fixture）：
// 共享 fixture 表达不了「成功终态先于后台登记到达」的乱序帧序（v4/telemetry turn.terminal
// 先关回合、迟到的 tool.updated/session.updated 再补登记——真实缺陷的到达顺序）。
// 场景（FAKE_SCENARIO 选择）：
//   bg-late-tool-reg     : 首回合段（文本 STARTED + 在途工具 started 无 result）→ telemetry turn.terminal
//                          success 先到 → +60ms 迟到同 turnId 工具结果宣告 exec_late → 补 session.updated
//                          登记 → 完成后回调回合（窗口内）→ CALLBACK-DONE
//   bg-late-session-reg  : 同上但无迟到工具结果，登记只经 session.updated（旧帧过滤的既有豁免通道）；
//                          回调晚于窗口（+1120ms > 窗口 800ms）→ 窗口到点先转正式等待态再接回调
//   bg-late-window-expire: 首回合段同上 → telemetry 终态后窗口内无任何登记也无回调 → 到点按原结果收尾
//   bg-fail-no-window    : 首回合段同上 → telemetry turn.terminal failed → 不开窗立即收口
fs.mkdirSync(path.join(workdir, 'provider'), { recursive: true })
fs.copyFileSync(path.join(path.dirname(fixture), 'provider', 'zcode-builtin.json'), path.join(workdir, 'provider', 'zcode-builtin.json'))
const lateRegFixture = path.join(workdir, 'fake-zcode-late-reg.mjs')
fs.writeFileSync(lateRegFixture, `
import readline from 'node:readline'
const scenario = process.env.FAKE_SCENARIO
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const event = (turnId, type, payload) => write({ method: 'session/event', params: { turnId, type, payload } })
const delta = (turnId, text) => event(turnId, 'model.streaming', { kind: 'text_delta', delta: text })
const toolStarted = (turnId, callId) => event(turnId, 'tool.updated', { kind: 'started', toolCallId: callId, toolName: 'Bash', args: '{"command":"sleep 12"}' })
const lateToolResult = (turnId, callId, taskId) => event(turnId, 'tool.updated', { kind: 'result', toolCallId: callId, toolName: 'Bash', result: { success: true, content: 'Command running in background with ID: ' + taskId + '. Output is being written to: ' + taskId + '.log. You will be notified when it completes.' } })
const bgUpdate = (taskId, status, extra = {}) => write({ method: 'session/event', params: { type: 'session.updated', payload: { taskId, toolCallId: 'call_' + taskId, toolName: 'Bash', taskKind: 'bash', command: 'sleep 12', description: 'Fake background ' + taskId, status, ...extra } } })
const terminalTelemetry = (turnId, status) => write({ method: 'v4/telemetry/event', params: { turnId, kind: 'turn.terminal', status } })
const callbackTurn = (text) => {
  event('turn_cb', 'turn.started', { backgroundSource: 'bash', inputSource: 'background_task', input: '<task-notification><task-id>bg</task-id></task-notification>' })
  delta('turn_cb', text)
  event('turn_cb', 'turn.completed', { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 9, tokenCount: 7, toolCallCount: 0 })
}
// 首回合段：文本 + 在途工具（started 无 result）——「后台启动迹象」的判定输入
const firstSegment = (turnId) => {
  event(turnId, 'turn.started', {})
  delta(turnId, 'STARTED')
  toolStarted(turnId, 'call_late')
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'session/create') return write({ id: msg.id, result: { session: { sessionId: 'sess_late' } } })
  if (msg.id !== undefined) write({ id: msg.id, result: {} })
  if (msg.method !== 'session/send') return
  if (scenario === 'bg-late-tool-reg') {
    firstSegment('turn_late')
    terminalTelemetry('turn_late', 'success')
    setTimeout(() => {
      // 迟到：同 turnId 的工具结果宣告后台任务（此刻回合已被首个终态关闭），随后补 session.updated 登记
      lateToolResult('turn_late', 'call_late', 'exec_late')
      event('turn_late', 'turn.completed', { response: 'STARTED', usage: { inputTokens: 1, outputTokens: 1 } })
      setTimeout(() => {
        bgUpdate('exec_late', 'running')
        setTimeout(() => {
          bgUpdate('exec_late', 'completed', { completedAt: Date.now() })
          callbackTurn('LATE-CALLBACK-DONE')
        }, 120)
      }, 60)
    }, 60)
    return
  }
  if (scenario === 'bg-late-session-reg') {
    firstSegment('turn_late')
    terminalTelemetry('turn_late', 'success')
    setTimeout(() => {
      // 迟到登记只经 session.updated（无迟到工具结果）
      bgUpdate('exec_late2', 'running')
      setTimeout(() => {
        bgUpdate('exec_late2', 'completed', { completedAt: Date.now() })
        // 回调晚于迟到登记窗口（120+1000 > 窗口 800ms）：窗口到点台账非空先转正式等待态，回调再被接住
        callbackTurn('LATE-SESSION-CB-DONE')
      }, 1000)
    }, 60)
    return
  }
  if (scenario === 'bg-late-window-expire') {
    firstSegment('turn_late')
    terminalTelemetry('turn_late', 'success')
    // 窗口内无任何迟到登记、也无回调：到点按首回合原结果收尾
    return
  }
  if (scenario === 'bg-fail-no-window') {
    firstSegment('turn_late')
    terminalTelemetry('turn_late', 'failed')
    return
  }
})
`)

let failed = false
const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`)
  console.log('  ✓', msg)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const withTimeout = (p, ms, label) => Promise.race([
  p,
  wait(ms).then(() => { throw new Error(`TIMEOUT: ${label}`) })
])
const waitUntil = (fn, ms = 6000, label = 'condition') => new Promise((resolve, reject) => {
  const t0 = Date.now()
  const tick = () => {
    let ok = false
    try { ok = fn() } catch {}
    if (ok) return resolve()
    if (Date.now() - t0 > ms) return reject(new Error(`TIMEOUT: ${label}`))
    setTimeout(tick, 15)
  }
  tick()
})
const isWaitingStatus = (e) => e.kind === 'status' && /后台任务还在跑/.test(e.text ?? '')

async function runScenario({ scenario, env = {}, fixture: fixturePath = fixture }) {
  process.env.FAKE_SCENARIO = scenario
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixturePath }))
  const events = []
  const turnEnds = []
  const heartbeats = []
  const bgWaits = []
  const state = { heartbeatsAtWait: -1 }
  let session = null
  let resolveFirst = null
  const firstTurnEnd = new Promise((resolve) => { resolveFirst = resolve })
  const settleFirst = (r) => { if (turnEnds.length === 1) resolveFirst?.(r) }
  backend.start({
    prompt: 'hi',
    workdir,
    mode: 'yolo',
    turn: { seq: 1, id: 'bg-turn-1' },
    events: {
      onEvent: (e) => {
        events.push(e)
        if (isWaitingStatus(e) && state.heartbeatsAtWait < 0) state.heartbeatsAtWait = heartbeats.length
      },
      onHeartbeat: () => { heartbeats.push(Date.now()) },
      onTurnEnd: (r) => {
        turnEnds.push(r)
        settleFirst(r)
      },
      onBackgroundWait: (w) => { bgWaits.push(w) }
    }
  }).then((s) => { session = s }).catch((e) => {
    // start 失败也要让 await firstTurnEnd 有结果（按失败收尾），不能悬住
    if (!turnEnds.length) {
      turnEnds.push({ ok: false, response: '', error: String(e) })
      settleFirst(turnEnds[0])
    }
  })
  return {
    events,
    turnEnds,
    heartbeats,
    bgWaits,
    state,
    firstTurnEnd,
    getSession: () => session,
    async close() {
      delete process.env.FAKE_SCENARIO
      delete process.env.AGENTDECK_BG_WAIT_CAP_MS
      delete process.env.AGENTDECK_BG_KEEPALIVE_MS
      delete process.env.AGENTDECK_BG_STALE_CAP_MS
      delete process.env.AGENTDECK_BG_QUIET_MS
      delete process.env.AGENTDECK_BG_QUERY_POLL_MS
      delete process.env.AGENTDECK_BG_CALLBACK_GRACE_MS
      delete process.env.AGENTDECK_BG_DRAIN_GRACE_MS
      if (session) await session.close().catch(() => {})
    }
  }
}

async function scenario(name, env, body, fixturePath) {
  console.log(`[${name}] ...`)
  const run = await runScenario({ scenario: name, env, ...(fixturePath ? { fixture: fixturePath } : {}) })
  try {
    await body(run)
  } catch (error) {
    failed = true
    console.error(`❌ [${name}]`, error instanceof Error ? error.message : error)
    await run.close().catch(() => {})
    process.exit(1)
  }
  await run.close().catch(() => {})
}

// ---- [0] 台账纯函数面 ----
console.log('[0] zcode-background 纯函数面...')
{
  assert(bg.isZcodeBackgroundUpdate({ taskId: 'exec_1', status: 'running' }) === true, 'taskId+status 双确认识别')
  assert(bg.isZcodeBackgroundUpdate({ taskId: 'exec_1' }) === false, '缺 status 不识别')
  assert(bg.isZcodeBackgroundUpdate({ status: 'running' }) === false, '缺 taskId 不识别')
  assert(bg.isZcodeBackgroundUpdate({ messageCount: 3 }) === false, '无关载荷（messageCount）不识别')
  assert(bg.backgroundStatusIsTerminal('completed') && bg.backgroundStatusIsTerminal('failed') && bg.backgroundStatusIsTerminal('killed') && bg.backgroundStatusIsTerminal('cancelled') && bg.backgroundStatusIsTerminal('lost'), '终态族识别')
  assert(bg.backgroundStatusIsTerminal('timed_out') && bg.backgroundStatusIsTerminal('spawn_error'), '协议枚举补齐（timed_out/spawn_error）')
  assert(!bg.backgroundStatusIsTerminal('running') && !bg.backgroundStatusIsTerminal('pending') && !bg.backgroundStatusIsTerminal('queued') && !bg.backgroundStatusIsTerminal('starting') && !bg.backgroundStatusIsTerminal('started'), '在跑族不误判终态')
  const up = bg.backgroundEntryFromUpdate({ taskId: 'exec_1', status: 'running', toolCallId: 'call_1', toolName: 'Bash', taskKind: 'bash', command: 'sleep 12', description: 'Sleep 12 seconds' })
  assert(up && !up.terminal && up.entry.description === 'Sleep 12 seconds' && up.entry.toolName === 'Bash', '登记条目解析')
  assert(bg.backgroundEntryFromUpdate({ taskId: 'exec_1', status: 'completed' })?.terminal === true, '完成 status 标记终态')
  assert(bg.backgroundEntryFromUpdate({ messageCount: 3 }) === null, '无关载荷解析返回 null')
  assert(bg.backgroundTaskLabel(up.entry) === 'Sleep 12 seconds', '文案优先 description')
  assert(bg.backgroundTaskLabel({ taskId: 't', toolCallId: '', toolName: 'Agent' }) === 'Agent', '文案回退 toolName')
  assert(bg.backgroundTaskLabel({ taskId: 'exec_x', toolCallId: '', toolName: '' }) === 'exec_x', '文案回退 taskId')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command running in background with ID: exec_abc. Output is being written to: log. You will be notified when it completes.') === 'exec_abc', '兜底 id 捕获不带句末标点')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command running in background with ID: exec_abc') === 'exec_abc', '兜底 id 捕获（无标点结尾）')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command moved to the background with ID: exec_mv. It is suspended and will resume on the next turn.') === 'exec_mv', '兜底 id 捕获（moved to the background with ID）')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command moved to the background (ID: exec_pc). Output is being written to: log.') === 'exec_pc', '兜底 id 捕获（括号变体排除闭合括号）')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command backgrounded by user with ID: exec_bgu. Output is being written to: log.') === 'exec_bgu', '兜底 id 捕获（backgrounded by user）')
  assert(bg.extractBackgroundTaskIdFromToolResult('normal tool output') === null, '普通工具结果不误捕获')
  assert(bg.isBackgroundCallbackTurnStart({ backgroundSource: 'bash', inputSource: 'background_task' }) === true, '回调回合识别（backgroundSource）')
  assert(bg.isBackgroundCallbackTurnStart({ inputSource: 'background_task' }) === true, '回调回合识别（仅 inputSource，OR 条件）')
  assert(bg.isBackgroundCallbackTurnStart({}) === false && bg.isBackgroundCallbackTurnStart({ backgroundSource: '' }) === false && bg.isBackgroundCallbackTurnStart({ inputSource: 'user' }) === false, '普通回合不识别为回调')
  // 「后台启动迹象」判定（迟到登记窗口的开关，hasBackgroundStartHints 纯函数）
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 0, gotResultSinceLastStart: true, sawBackgroundStartText: false }, 1000, 1500) === false, '无工具活动不开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 900, gotResultSinceLastStart: true, sawBackgroundStartText: false }, 1000, 1500) === false, '工具已出结果不开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 900, gotResultSinceLastStart: false, sawBackgroundStartText: false }, 1000, 1500) === true, '在途工具（窗口内启动尚无结果）开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 900, gotResultSinceLastStart: false, sawBackgroundStartText: false }, 1000, 1000) === true, '窗口边界（距终态恰好 windowMs）开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 900, gotResultSinceLastStart: false, sawBackgroundStartText: false }, 3000, 1500) === false, '工具启动早于窗口不开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 0, gotResultSinceLastStart: true, sawBackgroundStartText: true }, 1000, 1500) === true, '见过后台启动文案即开窗')
  assert(bg.hasBackgroundStartHints({ lastToolStartAt: 3000, gotResultSinceLastStart: true, sawBackgroundStartText: true }, 10000, 1500) === true, '后台启动文案优先于窗口时效')
  // Subagent / DynamicWorkflow 载荷识别（zcode.cjs 2026-12-13：default 分支 → session.updated）
  assert(bg.isZcodeBackgroundUpdate({ agentId: 'agent_1', background: true }) === true, 'SubagentSpawned（background+agentId 无 status）识别')
  assert(bg.isZcodeBackgroundUpdate({ agentId: 'a' }) === false, '裸 agentId 无 status/phase/background 不识别')
  assert(bg.isZcodeBackgroundUpdate({ runId: 'r' }) === false, '裸 runId 无 eventType/status 不识别')
  const spawn = bg.backgroundEntryFromUpdate({ agentId: 'agent_1', background: true, description: 'Probe', prompt: 'do probe' })
  assert(spawn && !spawn.terminal && spawn.entry.taskId === 'agent_1' && spawn.entry.kind === 'subagent' && spawn.entry.toolName === 'Agent' && spawn.entry.description === 'Probe', 'SubagentSpawned 条目解析（id/kind/文案）')
  const stopped = bg.backgroundEntryFromUpdate({ agentId: 'agent_1', status: 'completed' })
  assert(stopped?.terminal === true && stopped.entry.taskId === 'agent_1', 'SubagentStopped 按 status 终态')
  assert(bg.backgroundEntryFromUpdate({ agentId: 'agent_2', phase: 'stopped' })?.terminal === true, 'SubagentStopped 按 phase:stopped 终态')
  assert(bg.backgroundEntryFromUpdate({ agentId: 'agent_3', status: 'running' })?.terminal === false, '子代理 running 推送按在跑登记')
  const wf = bg.backgroundEntryFromUpdate({ runId: 'wf_1', eventType: 'run-started', status: 'started', name: 'WF' })
  assert(wf && !wf.terminal && wf.entry.taskId === 'wf_1' && wf.entry.kind === 'workflow' && wf.entry.toolName === 'Workflow' && wf.entry.description === 'WF', 'DynamicWorkflow run-started 条目解析')
  assert(bg.backgroundEntryFromUpdate({ runId: 'wf_1', eventType: 'run-settled', status: 'failed' })?.terminal === true, 'DynamicWorkflow run-settled 终态')
  assert(bg.backgroundEntryFromUpdate({ runId: 'wf_1', status: 'lost' })?.terminal === true, 'DynamicWorkflow 协议终态 status 终态')
  // 进展指纹与 lastActivityAt 维护
  assert(bg.zcodeBackgroundHasProgress(undefined, { taskId: 'x', toolCallId: '', toolName: 'Bash', outputSignature: 's1' }) === true, '新任务算进展')
  assert(bg.zcodeBackgroundHasProgress({ taskId: 'x', toolCallId: '', toolName: 'Bash', outputSignature: 's1' }, { taskId: 'x', toolCallId: '', toolName: 'Bash', outputSignature: 's1' }) === false, '同指纹重复推送不算进展')
  assert(bg.zcodeBackgroundHasProgress({ taskId: 'x', toolCallId: '', toolName: 'Bash', outputSignature: 's1' }, { taskId: 'x', toolCallId: '', toolName: 'Bash', outputSignature: 's2' }) === true, '指纹变化算进展')
  const meta = bg.backgroundEntryFromUpdate({ taskId: 'm', status: 'running', outputBytes: 120, outputTail: 'tail', cancellable: true })
  assert(meta?.entry.outputBytes === 120 && typeof meta.entry.outputSignature === 'string' && meta.entry.outputSignature.includes('120') && meta.entry.cancellable === true, '进展元数据提取（bytes/指纹/可取消）')
  const progressLedger = bg.createZcodeBackgroundLedger()
  progressLedger.register({ taskId: 'p', toolCallId: '', toolName: 'Bash', outputSignature: '10|a|||running', startedAt: 900, lastActivityAt: 1000 })
  progressLedger.register({ taskId: 'p', toolCallId: '', toolName: 'Bash', outputSignature: '10|a|||running' })
  assert(progressLedger.get('p')?.lastActivityAt === 1000, '重复同指纹快照不刷新 lastActivityAt')
  progressLedger.register({ taskId: 'p', toolCallId: '', toolName: 'Bash', outputSignature: '20|b|||running' })
  assert((progressLedger.get('p')?.lastActivityAt ?? 0) > 1000, '指纹变化刷新 lastActivityAt')
  assert(progressLedger.get('p')?.startedAt === 900, 'startedAt 首登固化不被增量覆盖')
  const waitSnapshot = bg.toZcodeBackgroundWait(5000, progressLedger, true)
  assert(waitSnapshot !== null && waitSnapshot.tasks.length === 1 && waitSnapshot.tasks[0].taskId === 'p' && waitSnapshot.tasks[0].startedAt === 900 && waitSnapshot.canCompleteNow === true, 'toZcodeBackgroundWait 快照投影')
  assert(bg.toZcodeBackgroundWait(5000, bg.createZcodeBackgroundLedger(), true) === null, '空台账快照为 null')
  process.env.AGENTDECK_BG_KEEPALIVE_MS = '123'
  assert(bg.bgKeepaliveMs() === 123, 'AGENTDECK_BG_KEEPALIVE_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_KEEPALIVE_MS
  assert(bg.bgKeepaliveMs() === 20_000, '续命间隔默认 20s')
  process.env.AGENTDECK_BG_WAIT_CAP_MS = '456'
  assert(bg.bgWaitCapMs() === 456, 'AGENTDECK_BG_WAIT_CAP_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_WAIT_CAP_MS
  assert(bg.bgWaitCapMs() === 4 * 60 * 60 * 1000, '等待总上限默认 4h')
  process.env.AGENTDECK_BG_STALE_CAP_MS = '789'
  assert(bg.bgStaleCapMs() === 789, 'AGENTDECK_BG_STALE_CAP_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_STALE_CAP_MS
  assert(bg.bgStaleCapMs() === 20 * 60 * 1000, '静默停滞阈值默认 20 分钟')
  process.env.AGENTDECK_BG_QUIET_MS = '321'
  assert(bg.bgQuietMs() === 321, 'AGENTDECK_BG_QUIET_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_QUIET_MS
  assert(bg.bgQuietMs() === 5 * 60 * 1000, '静默提醒阈值默认 5 分钟')
  process.env.AGENTDECK_BG_QUERY_POLL_MS = '654'
  assert(bg.bgQueryPollMs() === 654, 'AGENTDECK_BG_QUERY_POLL_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_QUERY_POLL_MS
  assert(bg.bgQueryPollMs() === 60_000, '同实例主动查询周期默认 60s')
  process.env.AGENTDECK_BG_CALLBACK_GRACE_MS = '111'
  assert(bg.bgCallbackGraceMs() === 111, 'AGENTDECK_BG_CALLBACK_GRACE_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_CALLBACK_GRACE_MS
  assert(bg.bgCallbackGraceMs() === 1_500, '竞态宽限窗默认 1500ms')
  process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '222'
  assert(bg.bgDrainGraceMs() === 222, 'AGENTDECK_BG_DRAIN_GRACE_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_DRAIN_GRACE_MS
  assert(bg.bgDrainGraceMs() === 5_000, '排水窗默认 5000ms')
  const ledger = bg.createZcodeBackgroundLedger()
  assert(ledger.size() === 0, '空台账')
  assert(ledger.register({ taskId: 'a', toolCallId: 'c', toolName: 'Bash' }) === 'added', '登记返回 added')
  assert(ledger.register({ taskId: 'a', toolCallId: 'c', toolName: 'Bash' }) === 'updated', '重复登记合并返回 updated')
  assert(ledger.size() === 1 && ledger.has('a'), '台账计数')
  assert(ledger.remove('a')?.taskId === 'a', '移除返回条目')
  assert(ledger.remove('a') === null, '未登记任务移除返回 null（不重复发状态行）')
  ledger.register({ taskId: 'b', toolCallId: 'c2', toolName: 'Agent', taskKind: 'subagent' })
  ledger.clear()
  assert(ledger.size() === 0, 'clear 清空')
}

// ---- [1] bg-callback ----
await scenario('bg-callback', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  await wait(200)
  assert(run.turnEnds.length === 0, '等待期不判完成（onTurnEnd 未调用）')
  assert(!run.events.some((e) => e.kind === 'final'), '等待期不发 final')
  const r = await withTimeout(run.firstTurnEnd, 8000, '回调后收尾')
  assert(r.ok, `回调后正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('CALLBACK-DONE'), '最终 response 是回调回合内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  assert(finals[0].text.includes('CALLBACK-DONE'), 'final 内容是回调回合文本')
  const statuses = run.events.filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  assert(statuses.some((t) => t.includes('后台任务已启动')), '状态行：后台任务已启动')
  assert(statuses.some((t) => t.includes('后台任务已完成')), '状态行：后台任务已完成')
  assert(statuses.some((t) => t.includes('后台任务还在跑')), '状态行：后台任务还在跑')
  assert(statuses.some((t) => t.includes('继续执行')), '状态行：继续执行')
  assert(run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('STARTED')), '首回合文本照常流出')
})

// ---- [2] bg-multi ----
await scenario('bg-multi', {}, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 12000, '多回调收尾')
  assert(r.ok, `多回调后收尾一次 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('CB2-DONE'), '最终 response 是最后一轮回调内容')
  await wait(400)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  const waits = run.events.filter(isWaitingStatus)
  assert(waits.length >= 2, `每个回合段后各进一次等待（got ${waits.length} 次）`)
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已启动/.test(e.text ?? '') && /exec_c/.test(e.text ?? '')), '回调回合里新起的后台任务已登记')
})

// ---- [3] bg-delegate ----
await scenario('bg-delegate', {}, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 8000, '委派标记收尾')
  assert(r.ok, '正常收尾')
  assert((r.delegationText ?? '').includes('<delegate'), `委派标记跨回合段累加不丢（got ${JSON.stringify(r.delegationText ?? '').slice(0, 120)}）`)
  assert((r.delegationText ?? '').includes('CALLBACK-DONE'), '委派扫描包含回调回合文本')
})

// ---- [4] bg-wait-send ----
await scenario('bg-wait-send', {}, async (run) => {
  await waitUntil(() => run.getSession() && run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const t0 = Date.now()
  await withTimeout(run.getSession().send('追加', { seq: 2, id: 'bg-turn-2' }), 9000, '等待期追问')
  const elapsed = Date.now() - t0
  assert(elapsed < 3000, `追问直发、不走 15 秒串行化（耗时 ${Math.round(elapsed)}ms）`)
  assert(run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('APPEND-REPLY')), '追问回合文本照常流出')
  const r = await withTimeout(run.firstTurnEnd, 10000, '回调后收尾')
  assert(r.ok && (r.response ?? '').includes('CB-DONE'), '追问后回调照常收尾，最终结果是回调内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
})

// ---- [5] bg-callback-active-send ----
await scenario('bg-callback-active-send', {}, async (run) => {
  await waitUntil(() => run.events.some((e) => e.kind === 'status' && /继续执行/.test(e.text ?? '')), 6000, '回调回合开始')
  await wait(120)
  assert(run.turnEnds.length === 0, '挂起的回调回合不收尾')
  const t0 = Date.now()
  await withTimeout(run.getSession().send('急事', { seq: 2, id: 'bg-turn-2' }), 12000, '打断回调的追问')
  assert(Date.now() - t0 < 14000, '打断路径在可控时间内完成（先 stop 再发）')
  const r = await withTimeout(run.firstTurnEnd, 8000, '追问回合收尾')
  assert(r.ok, `追问回合正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  assert(finals[0].text.includes('URGENT-REPLY'), '最终结果是追问那轮的回答')
  assert(!finals[0].text.includes('CALLBACK-PARTIAL'), '被中断的回调段不发 final')
})

// ---- [6] bg-wait-cap ----
// M4（I07 / §19.2）：总上限到期绝不按 ok=true 伪造成功，绝不发 cancelBackgroundTask，不把首回合半截回复发成 final
await scenario('bg-wait-cap', { AGENTDECK_BG_WAIT_CAP_MS: '700' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 10000, '等待上限收尾')
  assert(r.ok === false, `等待总上限以 ok=false 未确认收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert(/达到总上限/.test(r.error ?? '') && /结果尚未确认/.test(r.error ?? ''), `错误文案明确未确认（got ${r.error}）`)
  assert((r.response ?? '').includes('STARTED'), '保留首回合已流出文本供参考')
  assert(run.events.some((e) => e.kind === 'status' && /达到总上限/.test(e.text ?? '')), '有总上限截断状态行')
  await wait(300)
  assert(!run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask/.test(e.text ?? '')), '总上限到期绝不取消仍在运行的后台任务')
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 0, `总上限未确认不发伪造 final（got ${finals.length}）`)
  assert(run.bgWaits[run.bgWaits.length - 1] === null, '收尾后等待快照归 null')
})

// ---- [7] bg-then-exit ----
await scenario('bg-then-exit', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const r = await withTimeout(run.firstTurnEnd, 8000, '退出后收尾')
  assert(r.ok === false, `等待期进程退出以错误收尾（got ok=${r.ok}）`)
  assert(/进程退出/.test(r.error ?? ''), `错误说明进程退出（got ${String(r.error).slice(0, 80)}）`)
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
})

// ---- [8] keepalive（M6 §14.5 有意识更新，I05：撤除伪造心跳定时器，等待期零伪造心跳，宿主通过 pauseWatchdog 冻结回合看门狗） ----
await scenario('bg-callback', { AGENTDECK_BG_KEEPALIVE_MS: '40' }, async (run) => {
  await waitUntil(() => run.state.heartbeatsAtWait >= 0, 6000, '等待状态出现')
  const at = run.state.heartbeatsAtWait
  const r = await withTimeout(run.firstTurnEnd, 8000, '回调后收尾')
  assert(r.ok, '回调后正常收尾')
  assert(run.heartbeats.length === at, `M6 I05：等待期零伪造续命心跳（等待期心跳 ${run.heartbeats.length - at} 次）`)
})

// ---- [9] bg-timed-out ----
await scenario('bg-timed-out', {}, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 8000, 'timed_out 回调收尾')
  assert(r.ok, `timed_out 终态后回调正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('TO-CALLBACK-DONE'), '最终 response 是回调回合内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const statuses = run.events.filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  assert(statuses.some((t) => t.includes('后台任务已完成')), 'timed_out 按终态移除并报已完成')
})

// ---- [10] bg-pre-turn-end-race ----
await scenario('bg-pre-turn-end-race', { AGENTDECK_BG_CALLBACK_GRACE_MS: '500' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 8000, '竞态宽限收尾')
  assert(r.ok, `宽限窗接住回调后正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('RACE-CALLBACK-DONE'), '回调回合被宽限窗接住，未提前按 STARTED 判完成')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1 && (finals[0].text ?? '').includes('RACE-CALLBACK-DONE'), 'final 恰好一次且为回调内容')
  assert(run.events.some((e) => e.kind === 'status' && /继续执行/.test(e.text ?? '')), '回调回合照常开启')
})

// ---- [11] bg-subagent-workflow ----
await scenario('bg-subagent-workflow', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const firstWait = run.bgWaits.find((w) => w !== null)
  assert(firstWait && firstWait.tasks.length === 2, `等待快照含 subagent + workflow 两个任务（got ${firstWait ? firstWait.tasks.length : 'null'}）`)
  const kinds = firstWait.tasks.map((t) => t.kind).sort().join(',')
  assert(kinds === 'subagent,workflow', `任务类别归一化正确（got ${kinds}）`)
  const labels = firstWait.tasks.map((t) => t.label).join('|')
  assert(labels.includes('Probe subagent') && labels.includes('Deploy workflow'), `任务标签取 description/name（got ${labels}）`)
  const r = await withTimeout(run.firstTurnEnd, 8000, 'subagent/workflow 回调收尾')
  assert(r.ok, `回调正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('SUB-WF-DONE'), '最终 response 是回调回合内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const statuses = run.events.filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  assert(statuses.some((t) => t.includes('后台任务已启动') && t.includes('Probe subagent')), '子代理登记报已启动')
  assert(statuses.some((t) => t.includes('后台任务已启动') && t.includes('Deploy workflow')), '工作流登记报已启动')
  assert(run.bgWaits[run.bgWaits.length - 1] === null, '收尾后等待快照归 null')
})

// ---- [12] bg-stale-orphan ----
// M4（§14.4 有意识更新）：废止「静默到期发送 cancelBackgroundTask 并 ok=true 成功收尾」的旧行为（I06/I07/§19.2）；
// 静默跨过静默阈值仅标 stalled 提醒（零取消、不收尾），仅总上限 capped 时以 ok=false 未确认收尾且仍零取消
await scenario('bg-stale-orphan', { AGENTDECK_BG_QUIET_MS: '120', AGENTDECK_BG_STALE_CAP_MS: '260', AGENTDECK_BG_WAIT_CAP_MS: '800' }, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  await waitUntil(() => run.bgWaits.some((w) => w && w.progress === 'stalled'), 6000, '静默推进到 stalled 提醒')
  assert(run.turnEnds.length === 0, '静默跨过 bgStaleCapMs 绝不提前结束等待（I06）')
  assert(!run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask/.test(e.text ?? '')), '静默期绝不发 cancelBackgroundTask 误杀任务（I06）')
  assert(run.events.some((e) => e.kind === 'status' && /无新输出/.test(e.text ?? '') && /未自动取消/.test(e.text ?? '') && /exec_orphan/.test(e.text ?? '')), '有停滞提醒状态行且注明未自动取消并点名任务')
  const r = await withTimeout(run.firstTurnEnd, 8000, '等待总上限 capped 收尾')
  assert(r.ok === false, `总上限 capped 以 ok=false 未确认收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert(/达到总上限/.test(r.error ?? '') && /结果尚未确认/.test(r.error ?? ''), `错误文案明确总上限未确认（got ${r.error}）`)
  assert((r.response ?? '').includes('STARTED'), '保留首回合回复供排查')
  await wait(300)
  assert(!run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask/.test(e.text ?? '')), '总上限到期仍零 cancelBackgroundTask（§19.2）')
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 0, `总上限未确认不发伪造 final（got ${finals.length}）`)
  assert(run.bgWaits[run.bgWaits.length - 1] === null, '收尾后等待快照归 null')
})

// ---- [13] bg-stale-progress-refresh ----
await scenario('bg-stale-progress-refresh', { AGENTDECK_BG_STALE_CAP_MS: '400' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 10000, '持续进展任务回调收尾')
  assert(r.ok, `持续产出任务不被误杀，回调正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('LIVE-CB-DONE'), '最终 response 是回调回合内容')
  assert(!run.events.some((e) => e.kind === 'status' && /无新输出/.test(e.text ?? '')), '静默孤儿兜底未误伤持续产出的任务')
  assert(!run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask/.test(e.text ?? '')), '未对持续产出的任务发取消请求')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
})

// ---- [14] bg-manual-complete ----
await scenario('bg-manual-complete', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  await waitUntil(() => run.bgWaits.some((w) => w !== null), 6000, '等待快照推送')
  const result = await withTimeout(run.getSession().completeBackgroundWait(), 6000, '一键跳过等待')
  assert(result.ok, `completeBackgroundWait 返回成功 (got ${JSON.stringify(result)})`)
  const r = await withTimeout(run.firstTurnEnd, 6000, '跳过后收尾')
  assert(r.ok, `跳过等待按已有回复收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('STARTED'), '收尾带首回合回复')
  assert(run.events.some((e) => e.kind === 'status' && /已跳过后台任务等待/.test(e.text ?? '')), '有跳过等待状态行')
  await wait(300)
  assert(run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask:exec_manual/.test(e.text ?? '')), '对残留任务发出了取消请求')
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  assert(run.bgWaits.some((w) => w !== null), '等待期推送过非空快照')
  assert(run.bgWaits[run.bgWaits.length - 1] === null, '收尾后等待快照归 null')
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
})

// ---- [15] bg-cancelled-no-callback ----
await scenario('bg-cancelled-no-callback', { AGENTDECK_BG_DRAIN_GRACE_MS: '300' }, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const r = await withTimeout(run.firstTurnEnd, 8000, '排水窗自动收尾')
  assert(r.ok, `取消无回调经排水窗 ok=true 收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('STARTED'), '收尾带首回合回复')
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已结束（无后续回调）/.test(e.text ?? '')), '有排水窗收尾状态行')
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已完成/.test(e.text ?? '')), 'cancelled 按终态移除并报已完成')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  assert(run.bgWaits[run.bgWaits.length - 1] === null, '收尾后等待快照归 null')
})

// ---- [16] bg-query-running-capped ----
// §19.2 实测口径：同实例 backgroundBashOutput 证实任务仍在 running → 保持 liveness=alive 但静默照常推进 stalled，
// 总上限到期结论写明「仍在运行、被预算截断」，绝不发 cancelBackgroundTask
await scenario('bg-query-running-capped', { AGENTDECK_BG_QUIET_MS: '100', AGENTDECK_BG_STALE_CAP_MS: '220', AGENTDECK_BG_WAIT_CAP_MS: '680', AGENTDECK_BG_QUERY_POLL_MS: '70' }, async (run) => {
  await waitUntil(() => run.bgWaits.some((w) => w && w.progress === 'stalled'), 6000, '静默主动查询下仍推进到 stalled')
  const stalledWait = run.bgWaits.find((w) => w && w.progress === 'stalled')
  assert(stalledWait?.tasks[0]?.liveness === 'alive', `同实例查询证实 running 保持 liveness=alive（got ${stalledWait?.tasks[0]?.liveness}）`)
  assert(run.events.some((e) => e.kind === 'status' && /经主动查询确认仍在运行/.test(e.text ?? '')), '停滞状态行标注主动查询确认仍在运行')
  const r = await withTimeout(run.firstTurnEnd, 8000, '主动查询总上限收尾')
  assert(r.ok === false, '总上限 capped 以 ok=false 收尾')
  assert(/仍在运行、被预算截断/.test(r.error ?? ''), `错误文案写明仍在运行被预算截断（got ${r.error}）`)
  await wait(200)
  assert(!run.events.some((e) => e.kind === 'status' && /cancelBackgroundTask/.test(e.text ?? '')), '仍在运行绝不取消后台任务')
})

// ---- [17] bg-late-tool-reg：成功终态先于后台登记 → 迟到工具结果补登记 → 回调回合结果交付 ----
// 缺陷帧序（真机乱序）：telemetry turn.terminal 先关回合并按台账为空立刻收尾，迟到的
// tool.updated "running in background with ID: x" 被旧帧过滤、回调 turn.started 又因回合
// 已关闭被主动掐断。修复后：有「后台启动迹象」不立刻收尾，窗口内迟到登记生效、回调照常接住
await scenario('bg-late-tool-reg', { AGENTDECK_BG_CALLBACK_GRACE_MS: '800' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 8000, '迟到登记后回调收尾')
  assert(r.ok, `迟到登记接住后台任务并等回调收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('LATE-CALLBACK-DONE'), `最终交付的是回调回合结果而非首回合结果 (got ${JSON.stringify(r.response).slice(0, 80)})`)
  assert(!(r.response ?? '').includes('STARTED'), '首回合半截结果不被当最终交付')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1 && (finals[0].text ?? '').includes('LATE-CALLBACK-DONE'), 'final 恰好一次且为回调内容')
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已启动/.test(e.text ?? '')), '迟到的工具结果完成了后台任务登记')
  assert(run.events.some((e) => e.kind === 'status' && /继续执行/.test(e.text ?? '')), '回调回合照常开启')
  const lateResultEvents = run.events.filter((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.data?.toolCallId === 'call_late')
  assert(lateResultEvents.length === 0, '迟到的工具结果只用于登记，正文不当普通事件回放')
}, lateRegFixture)

// ---- [18] bg-late-session-reg：迟到登记只经 session.updated；窗口到点转正式等待态，迟到回调仍被接住 ----
await scenario('bg-late-session-reg', { AGENTDECK_BG_CALLBACK_GRACE_MS: '800' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 9000, 'session.updated 迟到登记后回调收尾')
  assert(r.ok, `session.updated 迟到登记生效并等回调收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('LATE-SESSION-CB-DONE'), `最终交付的是回调回合结果 (got ${JSON.stringify(r.response).slice(0, 80)})`)
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1 && (finals[0].text ?? '').includes('LATE-SESSION-CB-DONE'), 'final 恰好一次且为回调内容')
  assert(run.events.some(isWaitingStatus), '窗口到点台账非空，转正式后台等待态（等待回调晚于窗口）')
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已启动/.test(e.text ?? '') && /exec_late2/.test(e.text ?? '')), 'session.updated 的迟到登记报已启动')
}, lateRegFixture)

// ---- [19] bg-late-window-expire：有后台启动迹象但窗口内无登记无回调 → 按原结果及时收口 ----
await scenario('bg-late-window-expire', { AGENTDECK_BG_CALLBACK_GRACE_MS: '400' }, async (run) => {
  await waitUntil(() => run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('STARTED')), 6000, '首回合文本出现')
  const t0 = Date.now()
  const r = await withTimeout(run.firstTurnEnd, 3000, '窗口到期按原结果收尾')
  const elapsed = Date.now() - t0
  assert(r.ok, `窗口到期台账仍空按原结果正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('STARTED'), '交付的是首回合原结果（不伪造、不吞掉）')
  assert(elapsed < 1200, `窗口（400ms）到点即收口、不多等（耗时 ${elapsed}ms）`)
  assert(!run.events.some(isWaitingStatus), '台账为空不进后台等待态')
  await wait(200)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1 && (finals[0].text ?? '').includes('STARTED'), 'final 恰好一次且为首回合内容')
}, lateRegFixture)

// ---- [20] bg-fail-no-window：失败终态不开迟到登记窗口 ----
await scenario('bg-fail-no-window', { AGENTDECK_BG_CALLBACK_GRACE_MS: '800' }, async (run) => {
  await waitUntil(() => run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('STARTED')), 6000, '首回合文本出现')
  const t0 = Date.now()
  const r = await withTimeout(run.firstTurnEnd, 3000, '失败终态立即收尾')
  const elapsed = Date.now() - t0
  assert(r.ok === false, `失败终态以错误收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert(elapsed < 500, `失败终态不开窗、立即收口（耗时 ${elapsed}ms，窗口 800ms 未等满）`)
  await wait(200)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  assert(!run.events.some(isWaitingStatus), '失败终态不进后台等待态')
}, lateRegFixture)

if (failed) process.exit(1)
console.log('✅ SMOKE PASSED')
