/**
 * 启动隔离的真实 Electron、挂 CDP 与主进程 inspector，并注入测量探针。
 * 只使用临时目录；只清理本脚本启动的进程（含其 sidecar 子进程）和自己建的目录。
 *
 * 主进程里的 TaskStore / TaskRunner 实例经 inspector 一次性断点取得，不改 src/**。
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connectInspectorClient, getFreePort, sleep, waitForTarget } from './perf-runtime-cdp.mjs'

/* ---------------------------------------------------------------- 渲染层探针 */

// 会被 Page.addScriptToEvaluateOnNewDocument 注入，刷新后依旧生效。
function rendererProbe() {
  if (window.__pp) return
  const longtasks = []
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longtasks.push({ start: entry.startTime, duration: entry.duration })
  })
  observer.observe({ type: 'longtask', buffered: true })
  const drain = () => { for (const entry of observer.takeRecords()) longtasks.push({ start: entry.startTime, duration: entry.duration }) }
  const longTasksBetween = (from, to = Infinity) => {
    drain()
    const hit = longtasks.filter((task) => task.start + task.duration > from && task.start < to)
    return { count: hit.length, totalMs: hit.reduce((sum, task) => sum + task.duration, 0), maxMs: hit.reduce((max, task) => Math.max(max, task.duration), 0) }
  }
  // 下一次绘制：rAF 在绘制前执行，其中再投一个消息任务，落在本帧绘制之后。
  const afterPaint = (callback) => requestAnimationFrame(() => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => { channel.port1.close(); callback(performance.now()) }
    channel.port2.postMessage(0)
  })

  let keys = null
  window.addEventListener('keydown', (event) => {
    if (!keys || event.key === 'Shift') return
    const handled = performance.now()
    const pressed = event.timeStamp
    const bucket = keys
    // timeStamp 是探针发出按键的时刻（CDP timestamp），所以延迟含主进程阻塞造成的排队。
    afterPaint((painted) => bucket.push({ latency: painted - pressed, queued: handled - pressed }))
  }, true)

  let visible = null
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !visible) return
    const slot = visible
    slot.visibleAt = performance.timeOrigin + performance.now()
    afterPaint((painted) => { slot.paintAt = performance.timeOrigin + painted })
  })

  window.__pp = {
    afterPaint,
    longTasksBetween,
    epoch: () => performance.timeOrigin + performance.now(),
    startKeys: () => { keys = []; return performance.now() },
    stopKeys: (from) => { const samples = keys; keys = null; return { samples, longTasks: longTasksBetween(from) } },
    armVisible: () => { visible = {} },
    readVisible: () => visible,
    /** 等 DOM 连续 quietMs 没有变化且没有 longtask。 */
    quiet: (quietMs = 600, timeoutMs = 30000) => new Promise((resolve) => {
      const started = performance.now()
      let last = started
      const mutations = new MutationObserver(() => { last = performance.now() })
      mutations.observe(document.body, { subtree: true, childList: true, characterData: true })
      const timer = setInterval(() => {
        drain()
        const tail = longtasks.at(-1)
        const busyAt = Math.max(last, tail ? tail.start + tail.duration : 0)
        const now = performance.now()
        if (now - busyAt < quietMs && now - started < timeoutMs) return
        clearInterval(timer)
        mutations.disconnect()
        resolve(now - started < timeoutMs)
      }, 100)
    }),
    /**
     * 执行一次导航动作，量「首个目标内容绘制时间」「稳定时间」（最后一次 DOM 变化）与期间 longtask。
     * ready: {selector, marker}，主区域里首个匹配元素包含 marker。
     */
    measure: (actionSelector, ready, quietMs = 800, timeoutMs = 45000) => new Promise((resolve) => {
      const target = document.querySelector(actionSelector)
      if (!target) { resolve({ error: `找不到点击目标 ${actionSelector}` }); return }
      const main = document.querySelector('main.main')
      let firstPaint = null
      let seen = false
      let t0 = 0
      let last = 0
      const check = () => {
        if (seen) return
        const node = main.querySelector(ready.selector)
        // 只看 DOM 不读几何：读几何会强制布局，把应用的布局耗时挪到探针里。
        if (!node || (ready.marker && !node.textContent.includes(ready.marker))) return
        seen = true
        afterPaint((painted) => { firstPaint = painted })
      }
      const mutations = new MutationObserver(() => { last = performance.now(); check() })
      mutations.observe(main, { subtree: true, childList: true, characterData: true, attributes: true })
      t0 = performance.now()
      last = t0
      target.click()
      check()
      const timer = setInterval(() => {
        drain()
        const now = performance.now()
        const tail = longtasks.at(-1)
        const busyAt = Math.max(last, tail ? tail.start + tail.duration : 0)
        const done = firstPaint !== null && now - busyAt >= quietMs
        if (!done && now - t0 < timeoutMs) return
        clearInterval(timer)
        mutations.disconnect()
        if (firstPaint === null) { resolve({ error: `超时：未出现 ${ready.selector} ${ready.marker || ''}` }); return }
        const stable = Math.max(firstPaint, busyAt)
        resolve({ firstVisibleMs: firstPaint - t0, stableMs: stable - t0, longTasks: longTasksBetween(t0, stable + 50), timedOut: !done })
      }, 50)
    }),
    /** 逐帧记录一个锚点元素相对时间线视口的位置，返回最大漂移。 */
    watchAnchor: (ms) => new Promise((resolve) => {
      const log = document.querySelector('main.main .log.chat')
      const box = log.getBoundingClientRect()
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      let anchor = hit?.closest('.log-line, .bubble, .worklog, .turn-user, [data-turn-idx]') ?? hit
      if (!anchor || !log.contains(anchor)) { resolve({ error: '视口中央没有可用锚点' }); return }
      const text = anchor.textContent.slice(0, 120)
      const selector = anchor.className && typeof anchor.className === 'string' ? `.${anchor.className.trim().split(/\s+/)[0]}` : anchor.tagName
      const offset = () => anchor.getBoundingClientRect().top - log.getBoundingClientRect().top
      const initial = offset()
      let maxDriftPx = 0
      let lost = 0
      let frames = 0
      const startScroll = { height: log.scrollHeight, top: log.scrollTop }
      const started = performance.now()
      const tick = () => {
        frames += 1
        if (!anchor.isConnected) anchor = [...log.querySelectorAll(selector)].find((node) => node.textContent.slice(0, 120) === text) ?? anchor
        if (anchor.isConnected) maxDriftPx = Math.max(maxDriftPx, Math.abs(offset() - initial))
        else lost += 1
        if (performance.now() - started < ms) { requestAnimationFrame(tick); return }
        resolve({
          maxDriftPx, lostFrames: lost, frames,
          distanceFromBottomPx: log.scrollHeight - log.scrollTop - log.clientHeight,
          scrollHeightGrowthPx: log.scrollHeight - startScroll.height
        })
      }
      requestAnimationFrame(tick)
    })
  }
}

/* ---------------------------------------------------------------- 主进程探针 */

function mainProbe() {
  const load = process.getBuiltinModule('node:module')._load
  const electron = load('electron', null, false)
  const { monitorEventLoopDelay, performance } = process.getBuiltinModule('node:perf_hooks')
  const { store, runner } = globalThis.__ppObjects
  const window = () => electron.BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && /index\.html/.test(win.webContents.getURL()))
  const summary = (values) => {
    const sorted = [...values].sort((a, b) => a - b)
    const at = (p) => (sorted.length ? sorted[Math.floor((sorted.length - 1) * p)] : 0)
    return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1), totalMs: sorted.reduce((sum, v) => sum + v, 0) }
  }

  // tasks:events 调用次数与返回条数（含 sidecar 转发路径）。
  const calls = []
  const handlers = electron.ipcMain._invokeHandlers
  const original = handlers?.get('tasks:events')
  if (original) {
    handlers.set('tasks:events', async (...args) => {
      const result = await original(...args)
      calls.push({ at: Date.now(), taskId: args[1], returned: Array.isArray(result) ? result.length : 0 })
      return result
    })
  }

  let histogram = null
  let stream = null
  const chunk = (i) => (i % 3 === 1
    ? { kind: 'tool', text: `Read src/module-${String(i % 25).padStart(2, '0')}.ts`, data: { phase: 'call', tool: 'read', file: 'src/module-01.ts' } }
    : i % 3 === 2
      ? { kind: 'tool', text: `Read 42 lines，缓存命中，第 ${i} 批。`, data: { phase: 'result', durationMs: 12, ok: true } }
      : { kind: 'text', text: `流式输出第 ${i} 段：正在核对 \`computeModule(${i})\` 的 **缓存命中率** 与调用链。\n` })

  globalThis.__pp = {
    eventsCalls: () => (original ? calls.length : null),
    eventsSince: (index) => calls.slice(index),
    window: () => {
      const win = window()
      const bounds = win.getBounds()
      const display = electron.screen.getDisplayMatching(bounds)
      return { bounds, rendererPid: win.webContents.getOSProcessId(), displayHz: display.displayFrequency, scaleFactor: display.scaleFactor }
    },
    processes: () => electron.app.getAppMetrics().map((metric) => ({ type: metric.type, pid: metric.pid })),
    sidecarPids: () => process._getActiveHandles().filter((handle) => handle?.constructor?.name === 'ChildProcess' && handle.pid).map((handle) => handle.pid),
    minimize: () => { window().minimize(); return true },
    restore: () => { const win = window(); const at = performance.timeOrigin + performance.now(); win.restore(); win.focus(); return at },
    isMinimized: () => window().isMinimized(),
    startLoopDelay: () => { histogram?.disable(); histogram = monitorEventLoopDelay({ resolution: 10 }); histogram.enable(); return true },
    stopLoopDelay: () => {
      histogram.disable()
      const result = { p50Ms: histogram.percentile(50) / 1e6, p95Ms: histogram.percentile(95) / 1e6, maxMs: histogram.max / 1e6 }
      histogram = null
      return result
    },
    /** 只改渲染层看到的运行态，不落盘。 */
    pushStatus: (taskId, status) => {
      const task = store.get(taskId)
      window().webContents.send('task:updated', runner.hydrateTask({ ...task, status, ...(status === 'running' ? { endedAt: undefined } : {}) }))
      return true
    },
    /**
     * mode='push'：事件与状态只发给渲染层。mode='store'：真实 TaskStore.appendEvent / update 落盘，
     * 再走 runner.pushEvent / pushTask（含 Issue 投影与广播），与真实运行同一链路。
     */
    startStream: ({ mode, taskId, eventMs = 200, updateMs = 2000 }) => {
      const win = window()
      const before = store.get(taskId)
      const restore = { status: before.status, endedAt: before.endedAt, startedAt: before.startedAt, usage: before.usage }
      const timings = { appendEvent: [], update: [], pushTask: [], flush: [] }
      const time = (bucket, action) => { const t = performance.now(); try { return action() } finally { bucket.push(performance.now() - t) } }
      let events = 0
      let updates = 0
      let seq = before.eventCount
      const flush = store.flush
      if (mode === 'store') {
        store.flush = function (...args) { return time(timings.flush, () => flush.apply(this, args)) }
        time(timings.update, () => store.update(taskId, { status: 'running', startedAt: Date.now(), endedAt: undefined }))
        time(timings.pushTask, () => runner.pushTask(taskId))
      } else {
        globalThis.__pp.pushStatus(taskId, 'running')
      }
      const emit = () => {
        const event = { ts: Date.now(), ...chunk(++events) }
        if (mode === 'store') {
          const full = time(timings.appendEvent, () => store.appendEvent(taskId, event))
          if (full) runner.pushEvent(taskId, full)
        } else {
          win.webContents.send('task:event', { taskId, event: { v: 1, version: 1, seq: ++seq, ...event } })
        }
      }
      // 主线程被占住时定时器会丢拍，而真实 CLI 的输出会积压在管道里：按经过时间补发，保持平均频率。
      const startedAt = performance.now()
      const eventTimer = setInterval(() => {
        const due = Math.floor((performance.now() - startedAt) / eventMs)
        while (events < due) emit()
      }, eventMs)
      const updateTimer = setInterval(() => {
        updates += 1
        if (mode === 'store') {
          time(timings.update, () => store.update(taskId, { usage: { ...restore.usage, outputTokens: restore.usage.outputTokens + updates } }))
          time(timings.pushTask, () => runner.pushTask(taskId))
        } else {
          globalThis.__pp.pushStatus(taskId, 'running')
        }
      }, updateMs)
      stream = () => {
        clearInterval(eventTimer)
        clearInterval(updateTimer)
        const durationMs = performance.now() - startedAt
        if (mode === 'store') {
          store.flush = flush
          store.update(taskId, restore)
          runner.pushTask(taskId)
          store.flush()
        } else {
          globalThis.__pp.pushStatus(taskId, restore.status)
        }
        return {
          mode, durationMs, events, updates,
          ...(mode === 'store' ? { storeCalls: Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, summary(values)])) } : {})
        }
      }
      return true
    },
    stopStream: () => { const stop = stream; stream = null; return stop ? stop() : null }
  }
  return { tasks: store.list().length, hookedEvents: !!original }
}

/* ---------------------------------------------------------------- 取主进程实例 */

/** 在构建产物里定位 `class X` 的某个方法首行（0 起）。 */
function findMethod(outMain, className, method) {
  const files = fs.readdirSync(outMain, { recursive: true }).map(String).filter((file) => file.endsWith('.js'))
  for (const file of files) {
    const source = fs.readFileSync(path.join(outMain, file), 'utf8')
    const classAt = source.search(new RegExp(`\\bclass ${className}\\b`))
    if (classAt < 0) continue
    const found = new RegExp(`\\n  ${method}\\([^\\n]*\\) \\{\\r?\\n`).exec(source.slice(classAt))
    if (!found) continue
    const line = source.slice(0, classAt + found.index + found[0].length).split('\n').length - 1
    return { file: path.basename(file), line }
  }
  throw new Error(`构建产物里找不到 ${className}.${method}`)
}

/**
 * 用一次性断点拿到真实的 TaskStore / TaskRunner：触发 tasks:list，命中时把 this 挂到 globalThis。
 * 取完即 Debugger.disable，不影响后续测量。（Runtime.queryObjects 会让 Electron 主进程访问违例崩溃。）
 */
async function captureMainObjects(app, outMain) {
  const pending = { store: findMethod(outMain, 'TaskStore', 'list'), runner: findMethod(outMain, 'TaskRunner', 'hydrateTask') }
  await app.main.evaluate('globalThis.__ppObjects = {}', false)
  await app.main.send('Debugger.enable')
  const breakpoints = new Map()
  for (const [name, at] of Object.entries(pending)) {
    const { breakpointId } = await app.main.send('Debugger.setBreakpointByUrl', { urlRegex: at.file.replaceAll('.', '\\.') + '$', lineNumber: at.line })
    breakpoints.set(breakpointId, name)
  }
  let resolveAll
  const all = new Promise((resolve) => { resolveAll = resolve })
  const off = app.main.on('Debugger.paused', (event) => {
    void (async () => {
      for (const id of event.hitBreakpoints ?? []) {
        const name = breakpoints.get(id)
        if (!name) continue
        breakpoints.delete(id)
        await app.main.send('Debugger.evaluateOnCallFrame', { callFrameId: event.callFrames[0].callFrameId, expression: `globalThis.__ppObjects.${name} = this; true` })
        await app.main.send('Debugger.removeBreakpoint', { breakpointId: id })
      }
      await app.main.send('Debugger.resume')
      if (!breakpoints.size) resolveAll(true)
    })().catch(() => resolveAll(false))
  })
  const trigger = app.cdp.evaluate('window.agentdeck.tasks.list().then((list) => list.length)')
  const ok = await Promise.race([all, sleep(60_000).then(() => false)])
  off()
  await app.main.send('Debugger.disable')
  await trigger
  if (!ok) throw new Error('断点未命中，拿不到主进程 TaskStore/TaskRunner')
}

/* ---------------------------------------------------------------- 启动与清理 */

function isolatedEnv(tempBase, userDataDir, sidecarPort) {
  const home = path.join(tempBase, 'home')
  const roaming = path.join(home, 'AppData', 'Roaming')
  const local = path.join(home, 'AppData', 'Local')
  for (const dir of [roaming, local]) fs.mkdirSync(dir, { recursive: true })
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    // 不把当前会话的 agent/CLI 凭据与 AgentDeck 通道带进被测应用。
    if (/^(AGENTDECK|CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE|ZCODE|DSH|OPENCODE|PI)_/i.test(key) || /^(ELECTRON_RUN_AS_NODE|PATH)$/i.test(key)) continue
    env[key] = value
  }
  // PATH 只留系统目录（主进程靠 powershell.exe 确认进程身份）：合成任务与启动扫描都碰不到真实 CLI。
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  env.PATH = process.platform === 'win32' ? [path.join(systemRoot, 'System32'), systemRoot, path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';') : '/usr/bin:/bin'
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
    AGENTDECK_USER_DATA_DIR: userDataDir, AGENTDECK_DISABLE_HOT: '1', AGENTDECK_SIDECAR_PORT: String(sidecarPort)
  })
  return env
}

export async function launchApp({ root, electronPath, seed }) {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-perf-'))
  const userDataDir = path.join(tempBase, 'userData')
  const dirs = { userDataDir, sharedDir: path.join(tempBase, 'shared'), workspaceDir: path.join(tempBase, 'workspace') }
  const app = { tempBase, pageErrors: [], log: '', sidecarPids: [] }
  let child = null
  let exited = false

  app.close = async () => {
    try {
      if (app.main) app.sidecarPids = await Promise.race([app.main.evaluate('globalThis.__pp?.sidecarPids() ?? []', false), sleep(3000).then(() => [])])
    } catch { /* ignore */ }
    try {
      await Promise.race([app.main?.evaluate(`process.getBuiltinModule('node:module')._load('electron', null, false).app.quit()`, false), sleep(1000)])
    } catch { /* ignore */ }
    app.cdp?.close()
    app.main?.close()
    if (child) {
      for (let i = 0; i < 100 && !exited; i++) await sleep(100)
      if (!exited && process.platform === 'win32') {
        try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* ignore */ }
      } else if (!exited) {
        child.kill('SIGKILL')
      }
    }
    for (const pid of app.sidecarPids) {
      try { process.kill(pid, 0); process.kill(pid) } catch { /* 已退出 */ }
    }
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(tempBase, { recursive: true, force: true }); return } catch { await sleep(300) }
    }
    console.warn(`⚠ 临时目录未删净：${tempBase}`)
  }

  try {
    app.seed = seed(dirs)
    const [cdpPort, inspectPort, sidecarPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()])
    const spawnedAt = Date.now()
    child = spawn(
      electronPath,
      // 关闭 Windows 遮挡检测：别的窗口盖住被测窗口时不降帧；最小化行为不受影响。
      [root, `--remote-debugging-port=${cdpPort}`, `--inspect=127.0.0.1:${inspectPort}`, '--disable-features=CalculateNativeWinOcclusion'],
      { cwd: root, env: isolatedEnv(tempBase, userDataDir, sidecarPort), stdio: ['ignore', 'pipe', 'pipe'] }
    )
    child.on('exit', (code) => { exited = true; app.exitCode = code })
    child.stdout.on('data', (data) => { app.log = (app.log + data).slice(-8000) })
    child.stderr.on('data', (data) => { app.log = (app.log + data).slice(-8000) })

    const page = await waitForTarget(cdpPort, (t) => t.type === 'page' && /index\.html/.test(t.url), 90_000, () => !exited)
    app.cdp = await connectInspectorClient(page.webSocketDebuggerUrl)
    app.cdp.on('Runtime.exceptionThrown', (p) => app.pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text))
    app.cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') app.pageErrors.push(p.args?.map((a) => a.value ?? a.description).join(' ')) })
    await app.cdp.send('Runtime.enable')
    await app.cdp.send('Page.enable')
    await app.cdp.send('Performance.enable')
    const source = `(${rendererProbe.toString()})()`
    await app.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source })

    const waitReady = async () => {
      const deadline = Date.now() + 120_000
      for (;;) {
        try {
          if (await app.cdp.evaluate(`!!window.__pp && !!document.querySelector('aside.rail-sidebar') && !document.getElementById('splash')`)) return
        } catch { /* 导航中 */ }
        if (exited) throw new Error('Electron 提前退出')
        if (Date.now() > deadline) throw new Error('等待界面就绪超时')
        await sleep(100)
      }
    }
    await app.cdp.evaluate(`new Promise((r) => { if (document.readyState === 'complete') r(); else addEventListener('load', () => r()) })`)
    await app.cdp.evaluate(source)
    await waitReady()
    app.startupMs = Date.now() - spawnedAt

    const target = await waitForTarget(inspectPort, (t) => t.type === 'node', 30_000, () => !exited)
    app.main = await connectInspectorClient(target.webSocketDebuggerUrl)
    await app.main.send('Runtime.enable')
    // 启动期主进程可能还在做同步 IO，实例要等它们建完。
    await app.cdp.evaluate('window.agentdeck.tasks.list().then((list) => list.length)')
    await captureMainObjects(app, path.join(root, 'out', 'main'))
    app.mainInfo = await app.main.evaluate(`(${mainProbe.toString()})()`)

    // 等启动期的投影/快照落盘结束，再开始测量。
    const watched = [path.join(userDataDir, 'tasks', 'tasks.json'), path.join(userDataDir, 'issues', 'index.json')]
    const identity = () => watched.map((file) => { try { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}` } catch { return '' } }).join('|')
    for (let stable = 0, last = identity(), i = 0; stable < 8 && i < 240; i++) {
      await sleep(500)
      const next = identity()
      stable = next === last ? stable + 1 : 0
      last = next
    }
    await app.cdp.evaluate('window.__pp.quiet(1500)')

    app.waitReady = waitReady
    /** 刷新渲染进程（清掉内存缓存与页签）；主进程保持热态。 */
    app.reload = async () => {
      await app.cdp.evaluate('localStorage.clear(); sessionStorage.clear(); window.__ppStale = true')
      await app.cdp.send('Page.reload')
      for (let i = 0; i < 600; i++) {
        try { if (await app.cdp.evaluate('!window.__ppStale')) break } catch { /* 导航中 */ }
        await sleep(50)
      }
      await waitReady()
      await app.cdp.evaluate('window.__pp.quiet(800)')
    }
    return app
  } catch (error) {
    if (app.log.trim()) console.error('Electron 日志尾部：\n', app.log.slice(-3000))
    await app.close()
    throw error
  }
}
