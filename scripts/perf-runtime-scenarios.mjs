/** 真实规模交互场景。每个场景先刷新渲染进程，从同一状态出发。 */
import { execFile } from 'node:child_process'
import { percentile, round, sleep } from './perf-runtime-cdp.mjs'
import { MARKER_A, MARKER_B, TASK_A, TASK_B } from './perf-runtime-seed.mjs'

const COMPOSER = 'textarea[aria-label="追问内容"]'
const TURN = '.log.chat [data-turn-idx]'
const BOARD_NAV = 'aside.rail-sidebar button[aria-label^="看板"]'
const card = (id) => `article.board-card[data-task-id="${id}"]`
const tab = (id) => `.tab-bar [role="tab"][data-tab-id="${id}"]`
// 匹配事件正文里的「<标记> 回合 N」：任务 prompt 生成的占位回合不带它，避免把占位当成历史已到。
const READY_A = { selector: TURN, marker: `${MARKER_A} 回合` }
const READY_B = { selector: TURN, marker: `${MARKER_B} 回合` }
const A_LOADED = `!!document.querySelector('main.main ${TURN}')?.textContent.includes('${MARKER_A} 回合')`
const READY_BOARD = { selector: card(TASK_A) }
const TYPED = 'please check the cache hit rate and rerun the benchmark after the fix so we can compare latency numbers '

const epochSeconds = () => (performance.timeOrigin + performance.now()) / 1000

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted.at(-1) ?? 0),
    mean: round(sorted.length ? sorted.reduce((sum, v) => sum + v, 0) / sorted.length : 0)
  }
}

const roundLongTasks = (lt) => ({ count: lt.count, totalMs: round(lt.totalMs), maxMs: round(lt.maxMs) })
const roundAll = (object) => Object.fromEntries(Object.entries(object).map(([key, value]) => [
  key, typeof value === 'number' ? round(value) : value && typeof value === 'object' ? roundAll(value) : value
]))

function tools(app) {
  const page = (expression) => app.cdp.evaluate(expression)
  const main = (expression) => app.main.evaluate(expression, false)
  const waitFor = async (expression, label, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs
    while (!await page(expression)) {
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
      await sleep(30)
    }
  }
  const click = async (selector) => {
    await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, selector)
    await page(`document.querySelector(${JSON.stringify(selector)}).click()`)
  }
  const measure = async (selector, ready) => {
    await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, selector)
    const result = await page(`window.__pp.measure(${JSON.stringify(selector)}, ${JSON.stringify(ready)})`)
    if (result.error) throw new Error(result.error)
    return result
  }
  const quiet = (ms = 800) => page(`window.__pp.quiet(${ms})`)
  const key = (name, code, vk, extra = {}) => {
    const down = app.cdp.send('Input.dispatchKeyEvent', { type: extra.text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, timestamp: epochSeconds(), ...extra })
    const up = app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, modifiers: extra.modifiers ?? 0 })
    return Promise.all([down, up])
  }
  /** 打开命令面板并标记目标项，供 measure 点击（从 A 详情直达 B，不经看板）。 */
  const armPalette = async (marker) => {
    await key('k', 'KeyK', 75, { modifiers: 2 })
    await waitFor('!!document.querySelector(".palette-input")', '命令面板')
    await page('document.querySelector(".palette-input").focus()')
    await app.cdp.send('Input.insertText', { text: marker })
    const find = `[...document.querySelectorAll(".palette-item")].find((item) => item.textContent.includes(${JSON.stringify(marker)}))`
    await waitFor(`!!${find}`, `命令面板里的 ${marker}`)
    await quiet(300)
    await page(`${find}.setAttribute('data-pp-target', '')`)
    return '.palette-item[data-pp-target]'
  }
  const openA = async () => {
    await app.reload()
    await click(BOARD_NAV)
    await click(`${card(TASK_A)} .board-card-open`)
    await waitFor(A_LOADED, 'A 的时间线')
    await quiet(1000)
  }
  const logCenter = () => page(`(() => { const r = document.querySelector('main.main .log.chat').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  const wheel = async (deltaY, times = 1) => {
    const point = await logCenter()
    for (let i = 0; i < times; i++) {
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY })
      await sleep(60)
    }
  }
  const startStream = (mode) => main(`globalThis.__pp.startStream({ mode: '${mode}', taskId: '${TASK_A}' })`)
  const stopStream = () => main('globalThis.__pp.stopStream()')
  return { app, page, main, waitFor, click, measure, quiet, key, armPalette, openA, wheel, startStream, stopStream }
}

/* ---------------------------------------------------------------- 打字 */

async function typeText(t, text, intervalMs) {
  const pending = []
  const started = performance.now()
  for (let i = 0; i < text.length; i++) {
    const wait = started + i * intervalMs - performance.now()
    if (wait > 0) await sleep(wait)
    const ch = text[i]
    const code = ch === ' ' ? 'Space' : `Key${ch.toUpperCase()}`
    pending.push(t.key(ch, code, ch === ' ' ? 32 : ch.toUpperCase().charCodeAt(0), { text: ch, unmodifiedText: ch }))
  }
  await Promise.all(pending)
}

// hooks.begin / hooks.end 框出测量窗口（profile 用），不含刷新与打开任务的准备动作。
export async function typing(app, { chars = 100, intervalMs = 110, modes = ['idle', 'push', 'store'], hooks } = {}) {
  const t = tools(app)
  const text = TYPED.repeat(Math.ceil(chars / TYPED.length)).slice(0, chars)
  const result = {}
  for (const mode of modes) {
    await t.openA()
    await t.waitFor(`!!document.querySelector('${COMPOSER}') && !document.querySelector('${COMPOSER}').disabled`, '追问框可用')
    await t.page(`document.querySelector('${COMPOSER}').focus()`)
    await hooks?.begin()
    if (mode !== 'idle') {
      await t.startStream(mode)
      await sleep(1500)
    }
    await t.main('globalThis.__pp.startLoopDelay()')
    const from = await t.page('window.__pp.startKeys()')
    await typeText(t, text, intervalMs)
    await t.page('new Promise((r) => window.__pp.afterPaint(() => r()))')
    const keys = await t.page(`window.__pp.stopKeys(${from})`)
    const loopDelay = await t.main('globalThis.__pp.stopLoopDelay()')
    const stream = mode === 'idle' ? null : await t.stopStream()
    await hooks?.end()
    const typed = await t.page(`document.querySelector('${COMPOSER}').value.length`)
    result[mode] = {
      charsSent: text.length,
      charsInBox: typed,
      intervalMs,
      keyToPaintMs: stats(keys.samples.map((sample) => sample.latency)),
      queuedBeforeHandlerMs: stats(keys.samples.map((sample) => sample.queued)),
      longTasks: roundLongTasks(keys.longTasks),
      mainLoopDelayMs: roundAll(loopDelay),
      ...(stream ? { stream: roundAll(stream) } : {})
    }
    await t.quiet(1000)
  }
  return result
}

/* ---------------------------------------------------------------- 切换 */

export async function switching(app, { rounds = 5, hooks } = {}) {
  const t = tools(app)
  const samples = {}
  const record = async (name, selector, ready) => {
    const before = await t.main('globalThis.__pp.eventsCalls()')
    const result = await t.measure(selector, ready)
    const calls = before === null ? null : await t.main(`globalThis.__pp.eventsSince(${before})`)
    ;(samples[name] ??= []).push({
      firstVisibleMs: round(result.firstVisibleMs),
      stableMs: round(result.stableMs),
      longTasks: roundLongTasks(result.longTasks),
      eventsCalls: calls?.length ?? null,
      eventsReturned: calls?.reduce((sum, call) => sum + call.returned, 0) ?? null,
      ...(result.timedOut ? { timedOut: true } : {})
    })
  }
  for (let i = 0; i < rounds; i++) {
    await app.reload()
    await t.click(BOARD_NAV)
    await t.waitFor(`!!document.querySelector('${card(TASK_A)}')`, '看板卡片 A')
    await t.quiet()
    await hooks?.begin()
    await record('看板→A详情（首次）', `${card(TASK_A)} .board-card-open`, READY_A)
    const target = await t.armPalette(MARKER_B)
    await record('A→B（首次）', target, READY_B)
    await record('B→A（切回）', tab(TASK_A), READY_A)
    await record('A→B（切回）', tab(TASK_B), READY_B)
    await record('B→A（切回）', tab(TASK_A), READY_A)
    await record('详情→看板（首次）', BOARD_NAV, READY_BOARD)
    await record('看板→A详情（切回）', `${card(TASK_A)} .board-card-open`, READY_A)
    await record('详情→看板（切回）', BOARD_NAV, READY_BOARD)
    await record('看板→A详情（切回）', `${card(TASK_A)} .board-card-open`, READY_A)
    await hooks?.end()
  }
  const summary = {}
  for (const [name, list] of Object.entries(samples)) {
    const hasCalls = list[0].eventsCalls !== null
    summary[name] = {
      firstVisibleMs: stats(list.map((s) => s.firstVisibleMs)),
      stableMs: stats(list.map((s) => s.stableMs)),
      longTaskTotalMs: stats(list.map((s) => s.longTasks.totalMs)),
      eventsCallsPerSwitch: hasCalls ? stats(list.map((s) => s.eventsCalls)).mean : null,
      eventsReturnedPerSwitch: hasCalls ? stats(list.map((s) => s.eventsReturned)).mean : null
    }
  }
  return { rounds, summary, samples }
}

/* ---------------------------------------------------------------- 动画 CPU */

/**
 * 进程 CPU 占用（单核 %）。cycle 按 QueryProcessCycleTime 的实际周期计；tick 是 TotalProcessorTime。
 * 后者按时钟中断记账：动画是每帧一个短脉冲，和中断的相位在一次启动内相对固定，同样的负载会读出 0% 到 130%。
 */
function cpuSample(pids, ms) {
  if (process.platform !== 'win32') return Promise.resolve(null)
  // 两次读取放在同一个 PowerShell 进程里，进程启动与编译耗时不进采样窗口；周期频率用忙等标定。
  const script = `
$ProgressPreference='SilentlyContinue'
Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool QueryProcessCycleTime(IntPtr h, out ulong c);'
function cyc($p){$c=[uint64]0;[void][W.K]::QueryProcessCycleTime($p.Handle,[ref]$c);$c}
$self=Get-Process -Id $PID;$hz=0
foreach($n in 1..3){$w=[Diagnostics.Stopwatch]::StartNew();$c0=cyc $self;while($w.ElapsedMilliseconds -lt 100){};$r=((cyc $self)-$c0)/$w.Elapsed.TotalSeconds;if($r -gt $hz){$hz=$r}}
$list=@(Get-Process -Id ${pids.join(',')})
$c=@{};$t=@{};foreach($p in $list){$c[$p.Id]=cyc $p;$t[$p.Id]=$p.TotalProcessorTime.TotalMilliseconds}
$w=[Diagnostics.Stopwatch]::StartNew();Start-Sleep -Milliseconds ${ms}
$d=@{};foreach($p in $list){$d[$p.Id]=(cyc $p)-$c[$p.Id]}
$sec=$w.Elapsed.TotalSeconds
foreach($p in $list){$p.Refresh();"$($p.Id) $([int64]($d[$p.Id]/$hz/$sec*10000)) $([int64](($p.TotalProcessorTime.TotalMilliseconds-$t[$p.Id])/$sec*10))"}`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], (error, stdout) => {
    if (error) { reject(error); return }
    resolve(Object.fromEntries(stdout.trim().split(/\r?\n/).map((line) => {
      const [pid, cycle, tick] = line.split(' ').map(Number)
      return [pid, { cycle: round(cycle / 100), tick: round(tick / 100) }]
    })))
  }))
}

/** 整机 GPU 负载：别的程序在抢 GPU 时，GPU 进程的 CPU 读数会成倍变化。没有 nvidia-smi 则记 null。 */
function hostGpuPct() {
  return new Promise((resolve) => execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], (error, stdout) => {
    resolve(error ? null : Number(stdout.trim().split(/\r?\n/)[0]))
  }))
}

const median = (values) => {
  const list = values.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b)
  return list.length ? list[Math.floor((list.length - 1) / 2)] : null
}

// 同一次启动内每个状态采多次取中位；calm 两行是同环境对照，跨次比较先看它们和帧率、整机 GPU。
export async function animation(app, { windowMs = 4000, samples = 3, skins = ['deck'] } = {}) {
  const t = tools(app)
  await t.openA()
  const result = {}
  const gpuFeature = await t.main(`process.getBuiltinModule('node:module')._load('electron', null, false).app.getGPUFeatureStatus().gpu_compositing`)
  const seedSkin = await t.page('document.documentElement.dataset.skin ?? "obsidian"')
  for (const skin of skins) {
    await t.page(`document.documentElement.dataset.skin = '${skin}'`)
    for (const calm of [false, true]) {
      for (const running of [false, true]) {
        await t.page(`document.documentElement.dataset.effects = '${calm ? 'calm' : 'full'}'`)
        await t.main(`globalThis.__pp.pushStatus('${TASK_A}', '${running ? 'running' : 'done'}')`)
        await sleep(2000)
        // 实际帧率决定动画开销（高刷屏、熄屏、远程桌面都会改变它），跨次对比 CPU 前先看它。
        const fps = await t.page(`new Promise((resolve) => {
          let frames = 0
          const from = performance.now()
          const tick = () => {
            frames += 1
            const elapsed = performance.now() - from
            if (elapsed < 1000) requestAnimationFrame(tick)
            else resolve(Math.round((frames * 1000) / elapsed))
          }
          requestAnimationFrame(tick)
        })`)
        const { rendererPid } = await t.main('globalThis.__pp.window()')
        const processes = await t.main('globalThis.__pp.processes()')
        const gpu = processes.find((p) => p.type === 'GPU')?.pid
        const browser = processes.find((p) => p.type === 'Browser')?.pid
        const metrics = async () => Object.fromEntries((await app.cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
        const taken = []
        for (let i = 0; i < samples; i++) {
          const before = await metrics()
          const cpu = await cpuSample([rendererPid, gpu, browser].filter(Boolean), windowMs)
          const after = await metrics()
          const seconds = after.Timestamp - before.Timestamp
          taken.push({
            rendererCpuPct: cpu?.[rendererPid]?.cycle ?? null,
            gpuCpuPct: cpu?.[gpu]?.cycle ?? null,
            mainCpuPct: cpu?.[browser]?.cycle ?? null,
            rendererTickCpuPct: cpu?.[rendererPid]?.tick ?? null,
            gpuTickCpuPct: cpu?.[gpu]?.tick ?? null,
            mainThreadPct: round(((after.TaskDuration - before.TaskDuration) / seconds) * 100),
            recalcPerSec: round((after.RecalcStyleCount - before.RecalcStyleCount) / seconds),
            layoutCount: after.LayoutCount - before.LayoutCount,
            hostGpuPct: await hostGpuPct()
          })
        }
        const domAnimations = await t.page(`document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName || a.constructor.name)`)
        const page = await t.page('({ visibility: document.visibilityState, focused: document.hasFocus() })')
        result[`${running ? '运行态' : '空闲'}${calm ? ' calm' : ''}${skin === seedSkin ? '' : ` ${skin}`}`] = {
          windowMs, fps, skin, gpuCompositing: gpuFeature, ...page,
          ...Object.fromEntries(Object.keys(taken[0]).map((key) => [key, median(taken.map((s) => s[key]))])),
          runningAnimations: domAnimations.length,
          animationNames: [...new Set(domAnimations)],
          samples: taken
        }
      }
    }
  }
  await t.main(`globalThis.__pp.pushStatus('${TASK_A}', 'done')`)
  await t.page(`document.documentElement.dataset.effects = 'full'; document.documentElement.dataset.skin = '${seedSkin}'`)
  return result
}

/* ---------------------------------------------------------------- 最小化恢复 */

export async function restore(app, { repeats = 3, hiddenMs = 5000 } = {}) {
  const t = tools(app)
  const result = {}
  for (const variant of ['空闲', '运行中']) {
    await t.openA()
    await t.page(`document.querySelector('${COMPOSER}').focus()`)
    if (variant === '运行中') await t.startStream('store')
    const samples = []
    for (let i = 0; i < repeats; i++) {
      await sleep(1500)
      await t.main('globalThis.__pp.minimize()')
      await sleep(hiddenMs)
      const hidden = await t.page('document.visibilityState')
      await t.page('window.__pp.armVisible(); window.__pp.startKeys()')
      const callsBefore = await t.main('globalThis.__pp.eventsCalls()')
      const restoredAt = await t.main('globalThis.__pp.restore()')
      const pressed = t.key('z', 'KeyZ', 90, { text: 'z', unmodifiedText: 'z', timestamp: restoredAt / 1000 })
      await pressed
      await sleep(2500)
      const data = await t.page(`(() => {
        const from = ${restoredAt} - performance.timeOrigin
        const visible = window.__pp.readVisible()
        const keys = window.__pp.stopKeys(from)
        return {
          visibleMs: visible.visibleAt ? visible.visibleAt - ${restoredAt} : null,
          firstPaintMs: visible.paintAt ? visible.paintAt - ${restoredAt} : null,
          firstInteractiveMs: keys.samples[0]?.latency ?? null,
          longTasks: window.__pp.longTasksBetween(from, from + 2000)
        }
      })()`)
      const calls = callsBefore === null ? null : await t.main(`globalThis.__pp.eventsSince(${callsBefore})`)
      samples.push({ ...roundAll(data), hiddenState: hidden, eventsCalls: calls?.length ?? null })
    }
    if (variant === '运行中') await t.stopStream()
    const column = (pick) => stats(samples.map(pick).filter((v) => v !== null))
    result[variant] = {
      hiddenMs,
      visibleMs: column((s) => s.visibleMs),
      firstPaintMs: column((s) => s.firstPaintMs),
      firstInteractiveMs: column((s) => s.firstInteractiveMs),
      longTaskTotalMs: column((s) => s.longTasks.totalMs),
      longTaskMaxMs: column((s) => s.longTasks.maxMs),
      samples
    }
  }
  return result
}

/* ---------------------------------------------------------------- 真实排版检查 */

export async function layout(app) {
  const t = tools(app)
  const checks = []
  const add = (id, label, pass, detail) => checks.push({ id, label, pass: !!pass, detail })
  const run = async (id, label, body) => {
    try { await body() } catch (error) { add(id, label, false, { error: error.message }) }
  }
  const box = () => t.page(`new Promise((resolve) => window.__pp.afterPaint(() => {
    const el = document.querySelector('${COMPOSER}')
    resolve({ height: el.offsetHeight, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY, length: el.value.length })
  }))`)
  const fromBottom = () => t.page(`(() => { const log = document.querySelector('main.main .log.chat'); return Math.round(log.scrollHeight - log.scrollTop - log.clientHeight) })()`)

  await run('composer', '追问框高度', async () => {
    await t.openA()
    const initial = await box()
    add('composer.initial', '追问框初始高度', initial.height > 0 && initial.length === 0, initial)
    await t.page(`document.querySelector('${COMPOSER}').focus()`)
    for (let i = 1; i <= 5; i++) await app.cdp.send('Input.insertText', { text: `第 ${i} 行追问内容\n` })
    const grown = await box()
    add('composer.grow', '输入多行后增高', grown.height > initial.height + 10, grown)
    for (let i = 6; i <= 30; i++) await app.cdp.send('Input.insertText', { text: `第 ${i} 行追问内容\n` })
    const capped = await box()
    const scrolls = await t.page(`(() => { const el = document.querySelector('${COMPOSER}'); el.scrollTop = 0; el.scrollTop = 99999; return el.scrollTop })()`)
    add('composer.cap', '超上限后内部滚动', capped.height <= 242 && capped.height >= grown.height && capped.scrollHeight > capped.clientHeight + 1 && /auto|scroll/.test(capped.overflowY) && scrolls > 0, { ...capped, scrollTop: scrolls })
    await t.page(`document.querySelector('${COMPOSER}').select()`)
    await t.key('Delete', 'Delete', 46)
    await t.quiet(300)
    const cleared = await box()
    add('composer.clear', '清空后高度恢复', cleared.length === 0 && Math.abs(cleared.height - initial.height) <= 1, { ...cleared, initialHeight: initial.height })
  })

  await run('bottom', '切任务后时间线停在底部', async () => {
    await t.openA()
    const first = await fromBottom()
    const target = await t.armPalette(MARKER_B)
    await t.measure(target, READY_B)
    await sleep(500)
    const other = await fromBottom()
    await t.measure(tab(TASK_A), READY_A)
    await sleep(500)
    const back = await fromBottom()
    add('bottom', '切任务后时间线停在底部', [first, other, back].every((px) => px <= 40), { distanceFromBottomPx: { openA: first, switchToB: other, backToA: back } })
  })

  await run('streamScroll', '流式输出时上滚不被拉回底部', async () => {
    await t.openA()
    await t.startStream('push')
    try {
      await sleep(1200)
      await t.wheel(-300, 3)
      await sleep(300)
      const watch = await t.page('window.__pp.watchAnchor(3000)')
      add('streamScroll', '流式输出时上滚不被拉回底部', !watch.error && watch.maxDriftPx <= 4 && watch.distanceFromBottomPx > 40 && watch.scrollHeightGrowthPx > 0, roundAll(watch))
    } finally {
      await t.stopStream()
    }
  })

  await run('firstScreen', '首屏补齐时阅读位置不跳', async () => {
    await app.reload()
    await t.click(BOARD_NAV)
    await t.click(`${card(TASK_A)} .board-card-open`)
    await t.waitFor(A_LOADED, '首个历史回合')
    await t.wheel(-300, 2)
    const watch = await t.page('window.__pp.watchAnchor(2500)')
    add('firstScreen', '首屏补齐时阅读位置不跳', !watch.error && watch.maxDriftPx <= 4 && watch.distanceFromBottomPx > 40, roundAll(watch))
  })

  await run('loadEarlier', '补载更早回合时阅读位置不跳', async () => {
    await t.openA()
    const turns = () => t.page(`document.querySelectorAll('main.main ${TURN}').length`)
    const before = await turns()
    const watch = await t.page(`(() => { document.querySelector('main.main .log.chat').scrollTop = 100; return window.__pp.watchAnchor(2000) })()`)
    const after = await turns()
    add('loadEarlier', '补载更早回合时阅读位置不跳', !watch.error && watch.maxDriftPx <= 4 && after > before, { ...roundAll(watch), renderedTurnsBefore: before, renderedTurnsAfter: after })
  })
  return checks
}
