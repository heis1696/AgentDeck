// 探测脚本（M0 查清项 b）：ZCode app-server 后台任务的状态推送与查询接口实测。
// 只读调查工具：起真实 app-server --stdio，让模型起一个静默后台任务（sleep N），
// 被动记录全部线级 JSON（JSONL 落盘到临时目录，不提交），期间：
//   [Q] 对在跑任务逐个调用候选查询方法并原样记录响应（Method not found = 不存在）；
//   [R] 用第二个 app-server 实例 resume 同一 sessionId，看快照是否带出后台任务；
// 之后继续被动记录直到任务终态 + CLI 回调回合收尾，输出统计摘要 summary.json。
//
// 用法：node scripts/probe-zcode-background.mjs [--silent-seconds 720] [--out <dir>]
//        [--skip-query] [--skip-resume]
// 依赖：本机已安装 ZCode 桌面端（zcode.cjs）且已登录；Node ≥ 22.5（node:sqlite）。
// 协议要点（复用 src/main/backends/zcode.ts 的逆向事实）：换行分隔 JSON；
// session/create 前会先收到 session/requestRuntimePreferences（须应答）；
// session/subscribe 开事件推送；模型经 session/setModel 设置。
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const SILENT_SECONDS = Number(argOf('--silent-seconds', 720))
const SKIP_QUERY = args.includes('--skip-query')
const SKIP_RESUME = args.includes('--skip-resume')

const root = path.resolve(import.meta.dirname, '..')
const outDir = argOf('--out', null) ?? fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-probe-'))
fs.mkdirSync(outDir, { recursive: true })
const rawLogPath = path.join(outDir, 'wire-log.jsonl')
const rawLog = fs.createWriteStream(rawLogPath, { flags: 'a' })
const t0 = Date.now()
const stamp = () => new Date().toISOString()
const rel = () => Date.now() - t0

function logLine(dir, msg) {
  rawLog.write(`${JSON.stringify({ t: stamp(), ms: rel(), dir, ...(msg ?? {}) })}\n`)
}
const note = (...parts) => {
  const line = `[${Math.round(rel() / 1000)}s] ${parts.join(' ')}`
  console.log(line)
  logLine('note', { text: parts.join(' ') })
}

// ── 打包被测代码面（与 smoke-zcode-background-real.mjs 同法）：只借它的配置解析， ──
// ── 不用它的连接层——线级消息要自己落盘。zcode-background.ts 提供载荷识别纯函数。 ──
const outfile = path.join(outDir, 'bundle-zcode.cjs')
const bgOutfile = path.join(outDir, 'bundle-zcode-bg.cjs')
const cfgOutfile = path.join(outDir, 'bundle-zcode-config.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode-background.ts')],
  outfile: bgOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
// ensureZcodeCliProviderConfig 只在 zcode-config.ts 上（zcode.ts 未转出），单独打包
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode-config.ts')],
  outfile: cfgOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const zc = await import(pathToFileURL(outfile).href)
const zbg = await import(pathToFileURL(bgOutfile).href)
const zcfg = await import(pathToFileURL(cfgOutfile).href)

const bundle = zc.findZcodeBundle()
if (!bundle) {
  console.error('找不到 zcode.cjs')
  process.exit(1)
}
const provider = zcfg.ensureZcodeCliProviderConfig(bundle)
if (!provider.ok) {
  console.error('provider 配置失败:', provider.detail)
  process.exit(1)
}
const cfgCheck = zc.ensureZcodeCliConfig()
if (!cfgCheck.ok) {
  console.error('cli config 失败:', cfgCheck.detail)
  process.exit(1)
}
const node = zc.resolveNodeRuntime()
const catalog = zc.listZcodeModels()
const modelRef = catalog.models.find((m) => /5\.3-flash/i.test(m)) ?? catalog.defaultModel ?? catalog.models[0]
const selection = zc.buildModelSelectionFromCliConfig(modelRef, undefined, undefined, bundle)
const env = { ...process.env, ...zc.zcodeProviderRuntimeEnv(bundle) }
if (node.path === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
else delete env.ELECTRON_RUN_AS_NODE
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-probe-cwd-'))

note('zcode.cjs:', bundle, `(${fs.statSync(bundle).size} bytes)`)
note('node:', node.path, `(${node.source})`)
note('model:', selection ? `${selection.providerId}/${selection.modelId}${selection.options?.reasoningLevel ? ` @${selection.options.reasoningLevel}` : ''}` : '(服务端自选)')
note('outDir:', outDir)
note(`静默时长: sleep ${SILENT_SECONDS}`)

// ── 连接层（记录一切线级消息）────────────────────────────────────────────
let nextId = 1
const pending = new Map() // id -> {resolve, reject, timer, method, params, sentMs}
const state = {
  sessionId: '',
  bgTaskId: null,
  turn1EndedAt: 0,
  taskTerminalAt: 0,
  callbackTurnStartedAt: 0,
  callbackEndedAt: 0,
  done: false
}
const lateResponses = [] // 查询超时后才回来的响应

class Conn {
  constructor(tag) {
    this.tag = tag
    this.child = spawn(node.path, [bundle, 'app-server', '--stdio'], {
      cwd: workdir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.buffer = ''
    this.handlers = new Set()
    this.exited = false
    this.exitPromise = new Promise((resolve) => {
      this.child.on('exit', (code) => {
        this.exited = true
        logLine('note', { text: `${this.tag} process exited code=${code}` })
        resolve(code)
      })
      this.child.on('error', (e) => {
        logLine('note', { text: `${this.tag} spawn error: ${e.message}` })
        resolve(-1)
      })
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk
      let idx
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (!line) continue
        logLine('in', this.safeParse(line, this.tag))
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        this.dispatch(msg)
      }
    })
    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim()
      if (text) logLine('stderr', { text: text.slice(0, 2000) })
    })
  }
  safeParse(line, tag) {
    try {
      return JSON.parse(line)
    } catch {
      return { unparsed: String(line).slice(0, 400) }
    }
  }
  dispatch(msg) {
    // 响应（含迟到响应）：交给 pending；超时已撤的记入 lateResponses
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = pending.get(msg.id)
      if (p) {
        clearTimeout(p.timer)
        pending.delete(msg.id)
        p.msg = msg
        p.resolve(msg)
      } else if (this.tag === 'main') {
        lateResponses.push({ ms: rel(), msg })
      }
      return
    }
    // 服务端 → 客户端请求：一律应答（权限放行、偏好应答、其余空对象）
    if (msg.method !== undefined && msg.id !== undefined) {
      this.respondToServerRequest(msg)
      return
    }
    for (const h of this.handlers) h(msg)
  }
  respondToServerRequest(msg) {
    const method = String(msg.method)
    if (method === 'session/requestRuntimePreferences') {
      this.respond(msg.id, {
        askUserQuestionAutoResolutionEnabled: true,
        nativeSearchEnhancementsEnabled: true,
        memoryEnabled: false,
        modelContextBudgetStrategy: 'preflight-v1'
      })
      return
    }
    if (method === 'interaction/requestPermission') {
      const options = Array.isArray(msg.params?.options) ? msg.params.options : []
      const allow = options.find((o) => o?.response?.decision === 'allow')
      this.respond(msg.id, allow?.response ?? { decision: 'allow' })
      return
    }
    // requestUserInput 等一律空对象应答（yolo 语义近似）
    this.respond(msg.id, {})
  }
  request(method, params, timeoutMs = 30000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // 超时不撤销登记：迟到响应仍会进 lateResponses（main 连接）
        pending.delete(id)
        reject(new Error(`timeout ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer, method })
      const line = JSON.stringify({ id, method, params })
      logLine('out', { id, method, params })
      this.child.stdin.write(`${line}\n`)
    })
  }
  respond(id, result) {
    const line = JSON.stringify({ id, result })
    logLine('out', { id, result })
    this.child.stdin.write(`${line}\n`)
  }
  onMessage(h) {
    this.handlers.add(h)
    return () => this.handlers.delete(h)
  }
  kill() {
    try {
      this.child.kill()
    } catch {}
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timed_out', 'cancelled', 'canceled', 'spawn_error', 'lost'])

// 线级事件分类（供统计）
const tracked = {
  bgUpdates: [], // {ms, payload}
  turnEvents: [], // {ms, method, type, kind, payload?(截断)}
  methodCounts: new Map(), // notification method/session-event type -> count + 间隔样本
  firstSeen: new Map()
}
function classify(msg) {
  if (msg.method === 'session/event' || msg.method === 'session/event/v2') {
    const type = String(msg.params?.type ?? '')
    const payload = msg.params?.payload ?? {}
    const key = `session/event:${type}`
    recordPeriodic(key)
    if (type === 'session.updated') {
      const entry = zbg.backgroundEntryFromUpdate(payload)
      if (entry) {
        tracked.bgUpdates.push({ ms: rel(), payload, entry: entry.entry, terminal: entry.terminal })
        if (!state.bgTaskId && payload.taskId) {
          state.bgTaskId = String(payload.taskId)
          note('后台任务登记:', state.bgTaskId, `status=${payload.status}`)
        }
      }
    }
    if (type === 'turn.started' && zbg.isBackgroundCallbackTurnStart(payload) && state.turn1EndedAt) {
      state.callbackTurnStartedAt = rel()
      note('回调回合开口:', JSON.stringify(payload).slice(0, 200))
    }
    if (payload.response !== undefined && payload.usage !== undefined) {
      if (!state.turn1EndedAt) {
        state.turn1EndedAt = rel()
        note('首回合终态(response+usage)')
      } else if (state.callbackTurnStartedAt) {
        state.callbackEndedAt = rel()
        note('回调回合终态(response+usage)')
      }
    }
    if (payload.kind === 'turn.terminal' || type === 'turn.completed' || type === 'turn.failed') {
      tracked.turnEvents.push({ ms: rel(), type, kind: payload.kind, status: payload.status })
      if (!state.turn1EndedAt) {
        state.turn1EndedAt = rel()
        note('首回合终态(turn.terminal)')
      } else if (state.callbackTurnStartedAt && !state.callbackEndedAt) {
        state.callbackEndedAt = rel()
        note('回调回合终态(turn.terminal)')
      }
    }
    return
  }
  if (msg.method) recordPeriodic(msg.method)
}
function recordPeriodic(key) {
  const prev = tracked.firstSeen.get(key)
  if (prev === undefined) {
    tracked.firstSeen.set(key, { count: 1, lastMs: rel(), gaps: [] })
  } else {
    prev.gaps.push(rel() - prev.lastMs)
    prev.lastMs = rel()
    prev.count++
  }
}

const conn = new Conn('main')
conn.onMessage(classify)

const requestSafeOn = (target, method, params, timeoutMs = 15000) => requestOn(target, method, params, timeoutMs)
const requestSafe = (method, params, timeoutMs = 15000) => requestOn(conn, method, params, timeoutMs)
function requestOn(target, method, params, timeoutMs) {
  return new Promise((resolve) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, timeout: true, error: `timeout ${timeoutMs}ms: ${method}` })
    }, timeoutMs)
    pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve({ ok: true, result: msg.result, error: msg.error }) }, timer, method })
    logLine('out', { id, method, params })
    target.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  })
}

try {
  // [1] 会话建立
  const created = await conn.request('session/create', {
    workspace: { workspaceKey: workdir, workspacePath: workdir },
    mode: 'yolo'
  }, 60000)
  state.sessionId = String(created.result?.session?.sessionId ?? '')
  if (!state.sessionId) throw new Error(`session/create 未返回 sessionId: ${JSON.stringify(created).slice(0, 300)}`)
  note('sessionId:', state.sessionId)

  if (selection) {
    // 档位回退（照 zcode.ts setModelWithLevelFallback）
    const { modelLevelFallbacks, isReasoningLevelRejection } = zc
    let applied
    let firstRejection
    for (const level of modelLevelFallbacks(selection, undefined)) {
      const model = level === undefined
        ? { providerId: selection.providerId, modelId: selection.modelId }
        : { providerId: selection.providerId, modelId: selection.modelId, options: { reasoningLevel: level } }
      const r = await requestSafe('session/setModel', { sessionId: state.sessionId, model }, 20000)
      if (r.ok && !r.error) {
        applied = level
        break
      }
      const msg = r.error?.message ?? r.error ?? ''
      if (!isReasoningLevelRejection(String(msg))) throw new Error(`session/setModel 失败: ${JSON.stringify(r).slice(0, 200)}`)
      firstRejection ??= msg
    }
    if (applied === undefined && firstRejection) throw new Error(`setModel 全档位被拒: ${firstRejection}`)
    note('setModel 完成', applied ? `(level=${applied})` : '(无档位)')
  }

  await conn.request('session/subscribe', { sessionId: state.sessionId, deliveryKind: 'desktop-continuous' }, 20000)
  note('subscribe 完成')

  // [2] 派发提示词（静默后台任务）
  const PROMPT = [
    `请用 Bash 工具以 run_in_background 方式后台运行命令 \`sleep ${SILENT_SECONDS}\`，任务启动后立即只回复 STARTED，不要执行其他任何命令，不要等待这个任务。`,
    '之后你会收到这个后台任务完成的通知；收到通知后立即只回复 CALLBACK-DONE 并结束回复，不要执行其他命令。'
  ].join('\n')
  state.sendAck = await conn.request('session/send', { sessionId: state.sessionId, content: PROMPT }, 60000)
  note('session/send 已派发，等待模型起后台任务…')

  // [3] 等后台任务登记 + 首回合结束
  const waitStart = wait(120_000).then(() => 'timeout')
  const waitReady = (async () => {
    while (!(state.bgTaskId && state.turn1EndedAt)) await wait(250)
    return 'ready'
  })()
  if (await Promise.race([waitReady, waitStart]) === 'timeout') {
    throw new Error(`120 秒内后台任务/首回合终态未齐: taskId=${state.bgTaskId} turn1Ended=${state.turn1EndedAt > 0}`)
  }
  note(`任务在跑（${state.bgTaskId}），进入静默观测窗；先做查询接口探测与 resume 探测`)

  // [4] 查询接口探测（任务在跑）
  const queryResults = []
  if (!SKIP_QUERY) {
    const taskId = state.bgTaskId
    const candidates = [
      ['session/listBackgroundTasks', { sessionId: state.sessionId }],
      ['session/getBackgroundTask', { sessionId: state.sessionId, taskId }],
      ['session/backgroundTasks', { sessionId: state.sessionId }],
      ['session/tasks', { sessionId: state.sessionId }],
      ['task/list', { sessionId: state.sessionId }],
      ['session/get', { sessionId: state.sessionId }],
      ['session/info', { sessionId: state.sessionId }],
      // 静态枚举找到的疑似面
      ['v4/conversation/backgroundBashOutput', { sessionId: state.sessionId, workId: taskId }],
      ['tasks/get', { taskId }],
      ['tasks/list', {}],
      ['tasks/result', { taskId }],
      ['tasks/cancel', { taskId }],
      ['session/subagents', { sessionId: state.sessionId }],
      ['session/read', { sessionId: state.sessionId }],
      ['session/messages', { sessionId: state.sessionId }],
      ['session/events', { sessionId: state.sessionId }],
      ['session/debug', { sessionId: state.sessionId }],
      ['session/list', {}]
    ]
    for (const [method, params] of candidates) {
      const r = await requestSafe(method, params, 15000)
      queryResults.push({ method, params, ms: rel(), ...r, ...(r.result ? { resultPreview: JSON.stringify(r.result).slice(0, 600) } : {}) })
      const errDesc = r.error ? `${r.error.code ?? ''} ${String(r.error.message ?? r.error).slice(0, 120)}` : r.ok ? 'OK' : 'timeout'
      note(`查询 ${method} → ${errDesc}`)
    }
    // 查询期迟到响应会在任务完成后归入 lateResponses 落盘
  }

  // [5] 跨实例 resume 探测（任务仍在跑）
  let resumeProbe = null
  if (!SKIP_RESUME) {
    note('启动第二实例 resume 同一会话…')
    const conn2 = new Conn('resume')
    resumeProbe = { startedAtMs: rel(), messages: [] }
    const off2 = conn2.onMessage((msg) => {
      const brief = {
        ms: rel(),
        method: msg.method,
        type: msg.params?.type,
        id: msg.id,
        preview: JSON.stringify(msg.params ?? msg.result ?? msg.error ?? {}).slice(0, 500)
      }
      resumeProbe.messages.push(brief)
    })
    try {
      const rr = await conn2.request('session/resume', {
        sessionId: state.sessionId,
        workspace: { workspaceKey: workdir, workspacePath: workdir }
      }, 30000)
      resumeProbe.resumeResponsePreview = JSON.stringify(rr.result ?? rr.error).slice(0, 1500)
      resumeProbe.resumeError = rr.error ?? undefined
      await conn2.request('session/subscribe', { sessionId: state.sessionId, deliveryKind: 'desktop-continuous' }, 20000).catch((e) => {
        resumeProbe.subscribeError = String(e.message)
      })
      // 关键追加探测：新实例能否按已知 taskId 查询它没亲自拉起的任务
      const q2 = await requestSafeOn(conn2, 'v4/conversation/backgroundBashOutput', { sessionId: state.sessionId, workId: state.bgTaskId }, 15000)
      resumeProbe.backgroundBashOutputFromSecondInstance = {
        ...q2,
        ...(q2.result ? { resultPreview: JSON.stringify(q2.result).slice(0, 800) } : {})
      }
      note('第二实例 backgroundBashOutput →', q2.ok && !q2.error ? JSON.stringify(q2.result).slice(0, 200) : `error=${JSON.stringify(q2.error ?? '').slice(0, 150)}`)
      note('resume 完成，观察 25 秒快照推送…')
      await wait(25_000)
    } catch (e) {
      resumeProbe.fatalError = String(e.message)
    } finally {
      off2()
      resumeProbe.endedAtMs = rel()
      conn2.kill()
    }
    const resumeTaskVisible = resumeProbe.messages.some((m) => typeof m.preview === 'string' && m.preview.includes(state.bgTaskId))
    resumeProbe.taskVisibleInResume = resumeTaskVisible
    note(`resume 探测完成；快照带出后台任务: ${resumeTaskVisible ? '是' : '否'}`)
  }

  // [6] 被动等任务终态 + 回调回合收尾
  const budgetMs = SILENT_SECONDS * 1000 + 420_000
  const deadline = Date.now() + budgetMs
  note(`被动观测直至任务终态+回调收尾（预算 ${Math.round(budgetMs / 1000)}s）…`)
  while (Date.now() < deadline) {
    if (state.taskTerminalAt && state.callbackEndedAt) break
    const upd = tracked.bgUpdates[tracked.bgUpdates.length - 1]
    if (upd && upd.terminal && !state.taskTerminalAt) {
      state.taskTerminalAt = rel()
      note('任务终态推送:', JSON.stringify(upd.payload).slice(0, 300))
    }
    await wait(500)
  }

  // [7] 终态后再查询一次（验证 completed 状态可查 + 输出落盘可读）
  let postTerminalQuery = null
  if (state.taskTerminalAt) {
    postTerminalQuery = await requestSafe('v4/conversation/backgroundBashOutput', { sessionId: state.sessionId, workId: state.bgTaskId }, 15000)
    note('终态后 backgroundBashOutput →', postTerminalQuery.ok && !postTerminalQuery.error ? JSON.stringify(postTerminalQuery.result).slice(0, 300) : JSON.stringify(postTerminalQuery.error ?? '').slice(0, 200))
  }

  // [8] 汇总
  rawLog.end()
  await new Promise((r) => rawLog.end(r))
  const summary = buildSummary({ queryResults, resumeProbe, postTerminalQuery })
  const summaryPath = path.join(outDir, 'summary.json')
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
  console.log('\n===== SUMMARY =====')
  console.log(JSON.stringify(summary, null, 2))
  console.log(`\nraw log: ${rawLogPath}`)
  console.log(`summary: ${summaryPath}`)
  if (!state.taskTerminalAt || !state.callbackEndedAt) process.exitCode = 2
} catch (e) {
  note('FATAL:', String(e.stack ?? e))
  rawLog.end()
  process.exitCode = 1
} finally {
  conn.kill()
  await wait(500)
}

function buildSummary({ queryResults, resumeProbe, postTerminalQuery }) {
  const pct = (a, p) => {
    if (!a.length) return null
    const s = [...a].sort((x, y) => x - y)
    return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]
  }
  const stats = (a) => ({ n: a.length, min: a.length ? Math.min(...a) : null, median: pct(a, 0.5), max: a.length ? Math.max(...a) : null })

  const taskId = state.bgTaskId
  const taskPushes = tracked.bgUpdates.filter((u) => String(u.payload.taskId ?? '') === taskId)
  const pushGaps = []
  const pushDiffs = []
  for (let i = 0; i < taskPushes.length; i++) {
    if (i > 0) pushGaps.push(taskPushes[i].ms - taskPushes[i - 1].ms)
    if (i > 0) {
      const prev = taskPushes[i - 1].payload
      const cur = taskPushes[i].payload
      const changed = [...new Set([...Object.keys(prev), ...Object.keys(cur)])].filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(cur[k]))
      pushDiffs.push({ atMs: taskPushes[i].ms, changedFields: changed })
    }
  }
  // 每次推送的状态与关键计数
  const pushTable = taskPushes.map((u) => ({
    ms: u.ms,
    iso: new Date(t0 + u.ms).toISOString(),
    status: u.payload.status,
    outputBytes: u.payload.outputBytes,
    stdoutBytes: u.payload.stdoutBytes,
    stderrBytes: u.payload.stderrBytes,
    outputTailLen: typeof u.payload.outputTail === 'string' ? u.payload.outputTail.length : undefined,
    keys: Object.keys(u.payload)
  }))

  // 其它周期性消息：出现 ≥3 次的通知类型给间隔统计
  const periodic = {}
  for (const [key, v] of tracked.firstSeen.entries()) {
    if (v.count >= 3) periodic[key] = { count: v.count, gapsMs: stats(v.gaps) }
  }

  // 终态顺序
  const terminalIdx = tracked.bgUpdates.findIndex((u) => u.terminal)
  const afterTerminal = tracked.bgUpdates.slice(terminalIdx >= 0 ? terminalIdx : 0, terminalIdx >= 0 ? terminalIdx + 3 : 0).map((u) => ({ ms: u.ms, payload: u.payload }))

  return {
    meta: {
      startedAt: new Date(t0).toISOString(),
      silentSeconds: SILENT_SECONDS,
      zcodeBundle: bundle,
      zcodeBundleBytes: fs.statSync(bundle).size,
      zcodeBundleMtime: fs.statSync(bundle).mtime.toISOString(),
      nodePath: node.path,
      nodeSource: node.source,
      nodeVersion: process.version,
      model: selection ? `${selection.providerId}/${selection.modelId}` : null,
      queryProbed: !SKIP_QUERY,
      resumeProbed: !SKIP_RESUME,
      outDir
    },
    sessionId: state.sessionId,
    bgTaskId: taskId,
    timeline: {
      turn1EndedAtMs: state.turn1EndedAt || null,
      taskTerminalAtMs: state.taskTerminalAt || null,
      callbackTurnStartedAtMs: state.callbackTurnStartedAt || null,
      callbackEndedAtMs: state.callbackEndedAt || null,
      totalMs: rel()
    },
    pushStats: {
      total: taskPushes.length,
      gapsMs: stats(pushGaps),
      byStatus: taskPushes.reduce((acc, u) => {
        const s = String(u.payload.status ?? '')
        acc[s] = (acc[s] ?? 0) + 1
        return acc
      }, {}),
      pushes: pushTable,
      fieldDiffs: pushDiffs
    },
    terminalSequence: afterTerminal,
    queryResults,
    postTerminalQuery: postTerminalQuery
      ? { ...postTerminalQuery, ...(postTerminalQuery.result ? { resultPreview: JSON.stringify(postTerminalQuery.result).slice(0, 800) } : {}) }
      : null,
    lateResponses,
    resumeProbe,
    periodicMessages: periodic,
    otherBgUpdates: tracked.bgUpdates.filter((u) => String(u.payload.taskId ?? '') !== taskId).map((u) => ({ ms: u.ms, taskId: u.payload.taskId, status: u.payload.status }))
  }
}
