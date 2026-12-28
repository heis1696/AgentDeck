/**
 * Live Electron Runtime Performance Probe
 *
 * Launches the real built Electron app (out/main/bootstrap.js + out/renderer/index.html)
 * in a hermetically isolated temporary environment (temp userData, sharedDir, workspaceDir,
 * ephemeral CDP/Inspector/Sidecar ports) and measures:
 *   1. Cold startup timeline, splash video teardown, FCP/navigation timing
 *   2. Main-process memory, app.getAppMetrics(), event-loop delay, & IPC latencies
 *   3. View switches, full BoardView (120 cards) render & scroll, Command Palette, Theme toggle
 *   4. Heavy TaskDetail (2,000 events / 40 turns) open, timeline scroll FPS, RightDrawer Diff
 *   5. Live high-frequency event streaming burst (200 events @ 10ms intervals)
 *   6. Multi-cycle navigation memory/DOM/listener retention after forced GC
 *
 * Usage:
 *   node scripts/perf-runtime.mjs [--out <path/to/report.json>]
 */
import { execFileSync, spawn } from 'node:child_process'
import electronPath from 'electron'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const root = path.resolve(import.meta.dirname, '..')
const mainBootstrap = path.join(root, 'out', 'main', 'bootstrap.js')
const rendererHtml = path.join(root, 'out', 'renderer', 'index.html')

if (!fs.existsSync(mainBootstrap) || !fs.existsSync(rendererHtml)) {
  console.error('❌ Missing built Electron output (out/main/bootstrap.js or out/renderer/index.html). Run `npm run build` first.')
  process.exit(1)
}

const args = process.argv.slice(2)
let outPath = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) {
    outPath = path.resolve(args[i + 1])
    i++
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const round = (n, digits = 2) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : null)

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${pathname}`, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.setTimeout(3000, () => req.destroy(new Error('HTTP timeout')))
  })
}

async function waitForTarget(port, predicate, timeoutMs, isAlive) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const list = await getJson(port, '/json/list')
      const found = Array.isArray(list) ? list.find(predicate) : null
      if (found?.webSocketDebuggerUrl) return found
    } catch {
      /* waiting for target */
    }
    if (isAlive && !isAlive()) throw new Error(`Target on port ${port} exited before becoming ready`)
    if (Date.now() > deadline) throw new Error(`Timed out waiting for debug target on port ${port}`)
    await sleep(150)
  }
}

async function connectInspectorClient(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WebSocket connect timeout: ${wsUrl}`)), 10_000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`WebSocket connect failed: ${wsUrl}`)) }
  })
  let seq = 0
  const pending = new Map()
  const listeners = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`))
      else resolve(msg.result)
      return
    }
    if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params)
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`WebSocket closed before ${method}`))
      return
    }
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const on = (method, fn) => {
    const set = listeners.get(method) ?? new Set()
    set.add(fn)
    listeners.set(method, set)
    return () => set.delete(fn)
  }
  const evaluate = async (expression, awaitPromise = true) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate exception'
      throw new Error(desc)
    }
    return res?.result?.value
  }
  const close = () => {
    for (const [, p] of pending) p.reject(new Error('Client closed'))
    pending.clear()
    try { ws.close() } catch { /* ignore */ }
  }
  return { send, on, evaluate, close }
}

/* ------------------------------------------------------------------ Seed data */

function createSyntheticWorkspace(workspaceDir) {
  const srcDir = path.join(workspaceDir, 'src')
  const compDir = path.join(srcDir, 'components')
  const hooksDir = path.join(srcDir, 'hooks')
  const docsDir = path.join(workspaceDir, 'docs')
  fs.mkdirSync(compDir, { recursive: true })
  fs.mkdirSync(hooksDir, { recursive: true })
  fs.mkdirSync(docsDir, { recursive: true })

  for (let i = 1; i <= 25; i++) {
    fs.writeFileSync(path.join(srcDir, `module-${String(i).padStart(2, '0')}.ts`), [
      `export interface ModuleConfig${i} { id: string; enabled: boolean; threshold: number }`,
      `export function computeModule${i}(input: number): number {`,
      `  return Math.max(0, input * ${i} + ${(i * 7) % 13})`,
      `}`
    ].join('\n'))
  }
  for (let i = 1; i <= 20; i++) {
    fs.writeFileSync(path.join(compDir, `Panel${String(i).padStart(2, '0')}.tsx`), [
      `export function Panel${i}({ title }: { title: string }) {`,
      `  return <section className="panel-${i}">{title}</section>`,
      `}`
    ].join('\n'))
  }
  for (let i = 1; i <= 10; i++) {
    fs.writeFileSync(path.join(hooksDir, `useFeature${String(i).padStart(2, '0')}.ts`), [
      `export function useFeature${i}(seed: number) {`,
      `  return { key: 'feature-${i}', value: seed + ${i} }`,
      `}`
    ].join('\n'))
  }
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(path.join(docsDir, `note-${String(i).padStart(2, '0')}.md`), `# Note ${i}\n\nSynthetic workspace document ${i}.\n`)
  }
}

function buildMultiFileGitDiff() {
  const chunks = []
  for (let f = 1; f <= 6; f++) {
    const file = `src/module-0${f}.ts`
    const lines = [
      `diff --git a/${file} b/${file}`,
      `index 1111111..2222222 100644`,
      `--- a/${file}`,
      `+++ b/${file}`,
      `@@ -1,40 +1,46 @@`
    ]
    for (let l = 1; l <= 35; l++) {
      lines.push(` export const item_${f}_${l} = ${l * f}`)
      if (l % 7 === 0) {
        lines.push(`-export function legacy_${f}_${l}(x: number) { return x + ${l} }`)
        lines.push(`+export function optimized_${f}_${l}(x: number, factor = ${f}) { return x * factor + ${l} }`)
      }
    }
    chunks.push(lines.join('\n'))
  }
  return chunks.join('\n')
}

function writeHeroEvents(filePath, baseTs) {
  const stream = fs.createWriteStream(filePath, { encoding: 'utf8' })
  const turnCount = 40
  let seq = 0
  let ts = baseTs
  const writeLine = (obj) => {
    stream.write(`${JSON.stringify(obj)}\n`)
  }

  for (let t = 1; t <= turnCount; t++) {
    ts += 1000
    // 50 events per turn * 40 turns = 2000 events total
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 10), kind: 'user',
      text: `Round ${t}: Inspect performance metrics in \`src/module-${String((t % 25) + 1).padStart(2, '0')}.ts\` and verify output.`
    })
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 15), kind: 'thinking',
      text: `Analyzing module ${(t % 25) + 1}, checking call sites, estimating memory footprint and cache hit ratio across 4 stages.`
    })
    // 18 tool call/result pairs (36 events)
    for (let k = 1; k <= 18; k++) {
      const targetFile = `src/module-${String(((t + k) % 25) + 1).padStart(2, '0')}.ts`
      const isEdit = k % 6 === 0
      writeLine({
        v: 1, version: 1, seq: ++seq, ts: (ts += 5), kind: 'tool',
        text: isEdit ? `Edit ${targetFile}` : `Read ${targetFile}`,
        data: isEdit
          ? { phase: 'call', tool: 'edit', file: targetFile, additions: 6, deletions: 2 }
          : { phase: 'call', tool: 'read', file: targetFile }
      })
      writeLine({
        v: 1, version: 1, seq: ++seq, ts: (ts += 5), kind: 'tool',
        text: isEdit ? `Updated ${targetFile} (+6 -2)` : `Read 42 lines from ${targetFile}`,
        data: { phase: 'result', durationMs: 12 + (k % 15), ok: true }
      })
    }
    // 10 rich text/markdown/code events + 2 usage/status = 12 events (2+36+12 = 50/turn)
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 10), kind: 'text',
      text: `### Step ${t} Findings\n\n- Checked batch cache hit rate: **98.4%**\n- Avoided redundant full scans on \`module-${String((t % 25) + 1).padStart(2, '0')}.ts\`\n`
    })
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 10), kind: 'text',
      text: [
        '| Metric | Before | After |',
        '| --- | ---: | ---: |',
        `| Step ${t} latency | ${(42 + (t % 10)).toFixed(1)} ms | ${(8.2 + (t % 3)).toFixed(1)} ms |`,
        `| Allocations | ${1200 + t * 15} | ${210 + t * 2} |`,
        ''
      ].join('\n')
    })
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 10), kind: 'text',
      text: [
        '```ts',
        `export function batchProcessTurn${t}(items: readonly number[]): number {`,
        `  let acc = 0`,
        `  for (let i = 0; i < items.length; i++) acc += items[i] * ${t}`,
        `  return acc`,
        `}`,
        '```'
      ].join('\n')
    })
    for (let m = 1; m <= 7; m++) {
      writeLine({
        v: 1, version: 1, seq: ++seq, ts: (ts += 5), kind: 'text',
        text: `Verification checkpoint ${t}.${m}: confirmed zero regression on boundary case \`#${m}\` and verified serialization shape.\n`
      })
    }
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 5), kind: 'usage',
      text: '',
      data: { inputTokens: 1900 + t * 12, outputTokens: 340 + t * 3, totalTokens: 2240 + t * 15, durationMs: 920 + t * 10, costUsd: 0.01 }
    })
    writeLine({
      v: 1, version: 1, seq: ++seq, ts: (ts += 5), kind: 'status',
      text: `Turn ${t} completed`,
      data: { status: t === turnCount ? 'done' : 'running' }
    })
  }
  return new Promise((resolve, reject) => {
    stream.on('finish', () => resolve(seq))
    stream.on('error', reject)
    stream.end()
  })
}

async function seedDataset(userDataDir, sharedDir, workspaceDir) {
  fs.mkdirSync(path.join(userDataDir, 'tasks', 'task_hero_large'), { recursive: true })
  fs.mkdirSync(sharedDir, { recursive: true })

  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({
    theme: 'dark',
    sharedDir,
    mode: 'auto',
    concurrency: 2,
    workerConcurrency: 4,
    notifyOnDone: false,
    uiFontSize: 14
  }, null, 2))

  const now = Date.now()
  const dayMs = 86_400_000
  const todayStart = new Date(now).setHours(9, 0, 0, 0)
  const heroCreatedAt = Math.min(now - 300_000, todayStart + 60_000)

  const heroEventsCount = await writeHeroEvents(
    path.join(userDataDir, 'tasks', 'task_hero_large', 'events.jsonl'),
    heroCreatedAt
  )

  const tasks = []
  tasks.push({
    id: 'task_hero_large',
    title: 'Hero Benchmark Task — Large 2000-Event Turn & Diff Inspection',
    prompt: 'Analyze all modules in workspace, benchmark hot paths, apply batched caching optimizations, and produce a comprehensive verification summary.',
    workdir: workspaceDir,
    backend: 'claude',
    thinking: 'high',
    thinkingSource: 'user',
    trigger: 'assignment',
    status: 'done',
    createdAt: heroCreatedAt,
    startedAt: heroCreatedAt + 1500,
    endedAt: heroCreatedAt + 49_700,
    eventCount: heroEventsCount,
    gitStat: ' 6 files changed, 240 insertions(+), 85 deletions(-)',
    gitDiff: buildMultiFileGitDiff(),
    result: [
      '## Performance Summary',
      '',
      'Completed multi-module sweep across 25 source files and verified cache hit stability.',
      '',
      '```json',
      '{ "turns": 40, "events": 2000, "cacheHitRatio": 0.984 }',
      '```'
    ].join('\n'),
    usage: {
      inputTokens: 82000,
      outputTokens: 14500,
      totalTokens: 96500,
      costUsd: 0.42,
      durationMs: 48200,
      numTurns: 40
    }
  })

  const backends = ['claude', 'codex', 'zcode', 'opencode', 'agy']
  const statuses = ['done', 'done', 'done', 'failed', 'cancelled', 'queued']

  // 15 today tasks (indices 1..15)
  for (let i = 1; i <= 15; i++) {
    const id = `task_today_${String(i).padStart(2, '0')}`
    const st = statuses[i % statuses.length]
    const createdAt = Math.min(now - i * 15_000, todayStart + i * 30_000)
    const duration = 8_000 + i * 1_200
    const isLeader = i === 1 || i === 2
    tasks.push({
      id,
      title: isLeader ? `Leader Today #${i} — Multi-Worker Pipeline` : `Today Task #${i} (${st})`,
      prompt: `Execute scheduled workflow item #${i} inside synthetic workspace.`,
      workdir: workspaceDir,
      backend: backends[i % backends.length],
      trigger: 'assignment',
      status: st,
      ...(st === 'queued' ? { parked: true } : {}),
      createdAt,
      ...(st !== 'queued' ? { startedAt: createdAt + 500, endedAt: createdAt + duration } : {}),
      ...(st === 'done' ? { result: `Completed item #${i}` } : {}),
      ...(st === 'failed' ? { error: `Synthetic failure at step ${i}` } : {}),
      eventCount: 0,
      usage: {
        inputTokens: 4000 + i * 500,
        outputTokens: 900 + i * 120,
        totalTokens: 4900 + i * 620,
        costUsd: 0.03 + i * 0.005,
        durationMs: duration
      }
    })
  }

  // 104 historical tasks across last 14 days (total 1 + 15 + 104 = 120 tasks), including 8 delegated children (4 each for task_today_01 & task_today_02)
  for (let i = 1; i <= 104; i++) {
    const id = `task_hist_${String(i).padStart(3, '0')}`
    const st = statuses[i % statuses.length]
    const isDelegatedChild = i <= 8
    const parentTaskId = i <= 4 ? 'task_today_01' : i <= 8 ? 'task_today_02' : undefined
    const dayOffset = isDelegatedChild ? 0 : ((i % 14) + 1)
    const baseDay = new Date(now - dayOffset * dayMs).setHours(10 + (i % 8), (i * 7) % 60, 0, 0)
    const duration = 6_000 + (i % 15) * 1_500
    tasks.push({
      id,
      title: isDelegatedChild ? `Worker Subtask #${i}` : `Historical Task #${i} — Module Audit`,
      prompt: `Synthetic task #${i} prompt covering workspace verification and reporting.`,
      workdir: workspaceDir,
      backend: backends[i % backends.length],
      trigger: isDelegatedChild ? 'delegate' : 'assignment',
      ...(parentTaskId ? { parentTaskId, workerIndex: (i - 1) % 4 } : {}),
      status: st,
      ...(st === 'queued' ? { parked: true } : {}),
      createdAt: baseDay,
      ...(st !== 'queued' ? { startedAt: baseDay + 400, endedAt: baseDay + duration } : {}),
      ...(st === 'done' ? { result: `Finished audit #${i}` } : {}),
      ...(st === 'failed' ? { error: `Exit code 1 in audit #${i}` } : {}),
      eventCount: 0,
      usage: {
        inputTokens: 2500 + (i % 20) * 400,
        outputTokens: 600 + (i % 10) * 150,
        totalTokens: 3100 + (i % 20) * 550,
        costUsd: 0.02 + (i % 10) * 0.004,
        durationMs: duration
      }
    })
  }

  fs.writeFileSync(path.join(userDataDir, 'tasks', 'tasks.json'), JSON.stringify({
    schemaVersion: 1,
    tasks
  }))
  return { totalTasks: tasks.length, heroEventsCount }
}

/* ------------------------------------------------------------------ Setup & Run */

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-perf-'))
const userDataDir = path.join(tempBase, 'userData')
const sharedDir = path.join(tempBase, 'shared')
const workspaceDir = path.join(tempBase, 'workspace')

createSyntheticWorkspace(workspaceDir)
const seedMeta = await seedDataset(userDataDir, sharedDir, workspaceDir)

const [cdpPort, inspectPort, sidecarPort] = await Promise.all([getFreePort(), getFreePort(), getFreePort()])

const childEnv = { ...process.env }
delete childEnv.ELECTRON_RUN_AS_NODE
childEnv.AGENTDECK_USER_DATA_DIR = userDataDir
childEnv.AGENTDECK_DISABLE_HOT = '1'
childEnv.AGENTDECK_SIDECAR_PORT = String(sidecarPort)

let childLog = ''
const tSpawn = performance.now()
const child = spawn(
  electronPath,
  [root, `--remote-debugging-port=${cdpPort}`, `--inspect=127.0.0.1:${inspectPort}`],
  {
    cwd: root,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  }
)
child.stdout.on('data', (chunk) => { childLog += chunk })
child.stderr.on('data', (chunk) => { childLog += chunk })
const childAlive = () => child.exitCode === null && !child.killed

let cdp = null
let mainInsp = null
const pageErrors = []

const report = {
  meta: {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    seed: seedMeta
  },
  startup: {},
  mainProcess: { inspectorAttached: false },
  idleBaseline: {},
  ipcLatencies: {},
  interactions: {},
  streamingBurst: {},
  memoryRetention: {},
  pageErrors: [],
  warnings: [],
  failures: []
}

async function cleanup() {
  if (mainInsp) {
    try {
      await Promise.race([
        mainInsp.evaluate(`(() => {
          const mod = process.getBuiltinModule?.('node:module');
          const electron = mod?._load?.('electron', null, false) || process.mainModule?.require?.('electron') || globalThis.require?.('electron');
          electron?.app?.quit?.();
          return true;
        })()`, false),
        sleep(1000)
      ])
    } catch { /* ignore */ }
  }
  try { cdp?.close() } catch { /* ignore */ }
  try { mainInsp?.close() } catch { /* ignore */ }

  if (child.exitCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
  if (child.exitCode === null) {
    try { child.kill() } catch { /* ignore */ }
    await sleep(1000)
  }
  if (child.exitCode === null && process.platform === 'win32' && child.pid) {
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* ignore */ }
  }
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true })
      break
    } catch {
      await sleep(200)
    }
  }
}

try {
  /* ---------------------------------------------- 1. Attach CDP & Startup */
  const pageTarget = await waitForTarget(cdpPort, (t) => t.type === 'page' && !String(t.url).startsWith('devtools://'), 45_000, childAlive)
  const cdpAttachMs = performance.now() - tSpawn
  cdp = await connectInspectorClient(pageTarget.webSocketDebuggerUrl)

  cdp.on('Runtime.exceptionThrown', (params) => {
    pageErrors.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'exceptionThrown')
  })
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      pageErrors.push(params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error')
    }
  })

  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Performance.enable')
  await cdp.send('HeapProfiler.enable')

  let domReadyMs = null
  let interactiveMs = null
  const startupDeadline = performance.now() + 30_000
  while (performance.now() < startupDeadline) {
    const state = await cdp.evaluate(`(() => {
      const rootEl = document.getElementById('root');
      const splash = document.getElementById('splash');
      const readyDom = document.readyState === 'complete' && !!rootEl && rootEl.childElementCount > 0;
      const hydrated = readyDom && !!window.agentdeck && (!splash || splash.dataset.done === '1');
      return { readyDom, hydrated };
    })()`)
    const nowMs = performance.now() - tSpawn
    if (domReadyMs === null && state.readyDom) domReadyMs = nowMs
    if (state.hydrated) {
      interactiveMs = nowMs
      break
    }
    await sleep(40)
  }
  if (interactiveMs === null) throw new Error('Renderer did not become interactive within 30s')

  // Verify splash node & video decoder teardown (splash plays out its intro, then fades for 700ms)
  const splashDeadline = performance.now() + 5_000
  while (performance.now() < splashDeadline && await cdp.evaluate(`!!document.getElementById('splash')`)) await sleep(50)
  const splashCheck = await cdp.evaluate(`(() => {
    const splash = document.getElementById('splash');
    const videos = document.querySelectorAll('#splash video, video');
    return { splashExists: !!splash, videoCount: videos.length };
  })()`)

  const navAndPaint = await cdp.evaluate(`(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const paints = Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, p.startTime]));
    return {
      domInteractive: nav ? nav.domInteractive : null,
      domContentLoadedEventEnd: nav ? nav.domContentLoadedEventEnd : null,
      loadEventEnd: nav ? nav.loadEventEnd : null,
      firstPaint: paints['first-paint'] ?? null,
      firstContentfulPaint: paints['first-contentful-paint'] ?? null
    };
  })()`)

  report.startup = {
    cdpAttachMs: round(cdpAttachMs),
    domReadyMs: round(domReadyMs),
    interactiveMs: round(interactiveMs),
    splashRemoved: !splashCheck.splashExists && splashCheck.videoCount === 0,
    splashCheck,
    navigation: {
      domInteractiveMs: round(navAndPaint.domInteractive),
      domContentLoadedMs: round(navAndPaint.domContentLoadedEventEnd),
      loadEventEndMs: round(navAndPaint.loadEventEnd),
      firstPaintMs: round(navAndPaint.firstPaint),
      firstContentfulPaintMs: round(navAndPaint.firstContentfulPaint)
    }
  }

  // Inject renderer Long Task, CLS, and rAF frame sampler
  await cdp.evaluate(`(() => {
    window.__perfLongTasks = [];
    window.__perfCls = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__perfLongTasks.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name });
        }
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) window.__perfCls += entry.value;
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
    let rafId = 0;
    let frameTimes = [];
    let lastTs = 0;
    let running = false;
    window.__perfStartFrames = () => {
      frameTimes = [];
      lastTs = 0;
      running = true;
      const tick = (ts) => {
        if (!running) return;
        if (lastTs > 0) frameTimes.push(ts - lastTs);
        lastTs = ts;
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };
    window.__perfStopFrames = () => {
      running = false;
      cancelAnimationFrame(rafId);
      const sorted = [...frameTimes].sort((a, b) => a - b);
      const total = frameTimes.reduce((s, v) => s + v, 0);
      const pct = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] : 0;
      return {
        count: frameTimes.length,
        fps: total > 0 ? (frameTimes.length * 1000) / total : 0,
        p50Ms: pct(0.5),
        p95Ms: pct(0.95),
        maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
        over20ms: frameTimes.filter((v) => v > 20).length,
        over50ms: frameTimes.filter((v) => v > 50).length
      };
    };
  })()`)

  /* ---------------------------------------------- 2. Attach Main Inspector */
  try {
    const nodeTarget = await waitForTarget(inspectPort, (t) => t.type === 'node', 6000, childAlive)
    mainInsp = await connectInspectorClient(nodeTarget.webSocketDebuggerUrl)
    await mainInsp.send('Runtime.enable')
    const mainSetup = await mainInsp.evaluate(`(() => {
      const perfHooks = process.getBuiltinModule?.('node:perf_hooks') || process.mainModule?.require?.('node:perf_hooks');
      let eld = null;
      if (perfHooks?.monitorEventLoopDelay) {
        eld = perfHooks.monitorEventLoopDelay({ resolution: 10 });
        eld.enable();
      }
      let driftSamples = [];
      let driftTimer = null;
      if (!eld) {
        let prev = performance.now();
        driftTimer = setInterval(() => {
          const now = performance.now();
          driftSamples.push(Math.max(0, now - prev - 20));
          prev = now;
        }, 20);
        driftTimer.unref?.();
      }
      const getElectron = () => {
        try {
          const mod = process.getBuiltinModule?.('node:module');
          return mod?._load?.('electron', null, false) || process.mainModule?.require?.('electron') || globalThis.require?.('electron') || null;
        } catch { return null; }
      };
      globalThis.__perfReadMain = () => {
        const mem = process.memoryUsage();
        const electron = getElectron();
        const metrics = electron?.app?.getAppMetrics?.() || [];
        let eldStat = null;
        if (eld) {
          eldStat = {
            p50Ms: eld.percentile(50) / 1e6,
            p95Ms: eld.percentile(95) / 1e6,
            maxMs: eld.max / 1e6
          };
          eld.reset();
        } else if (driftSamples.length) {
          const sorted = [...driftSamples].sort((a, b) => a - b);
          const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
          eldStat = { p50Ms: pct(0.5), p95Ms: pct(0.95), maxMs: sorted[sorted.length - 1] };
          driftSamples = [];
        }
        return {
          rssMB: mem.rss / (1024 * 1024),
          heapUsedMB: mem.heapUsed / (1024 * 1024),
          heapTotalMB: mem.heapTotal / (1024 * 1024),
          externalMB: mem.external / (1024 * 1024),
          uptimeSec: process.uptime(),
          eld: eldStat,
          hasWindow: !!electron?.BrowserWindow?.getAllWindows?.()?.length,
          appMetrics: metrics.map((m) => ({
            type: m.type,
            pid: m.pid,
            workingSetMB: m.memory?.workingSetSize ? m.memory.workingSetSize / 1024 : null,
            privateBytesMB: m.memory?.privateBytes ? m.memory.privateBytes / 1024 : null,
            percentCPUUsage: m.cpu?.percentCPUUsage ?? null
          }))
        };
      };
      return { installed: true, hasEld: !!eld, hasElectron: !!getElectron() };
    })()`, false)
    report.mainProcess.inspectorAttached = true
    report.mainProcess.setup = mainSetup
  } catch (err) {
    report.mainProcess.inspectorError = err?.message ?? String(err)
  }

  const getCdpMetricsMap = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics')
    return Object.fromEntries(metrics.map((m) => [m.name, m.value]))
  }

  const readLongTaskCount = () => cdp.evaluate('window.__perfLongTasks.length')

  const measureAction = async (name, fn) => {
    const ltBefore = await readLongTaskCount()
    const mBefore = await getCdpMetricsMap()
    const t0 = performance.now()
    const inner = await fn()
    await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
    const wallMs = performance.now() - t0
    const mAfter = await getCdpMetricsMap()
    const newLts = await cdp.evaluate(`window.__perfLongTasks.slice(${ltBefore})`)
    const ltTotal = newLts.reduce((s, x) => s + x.duration, 0)
    const ltMax = newLts.reduce((m, x) => Math.max(m, x.duration), 0)
    return {
      name,
      wallMs: round(wallMs),
      longTasks: { count: newLts.length, maxMs: round(ltMax), totalMs: round(ltTotal) },
      layoutCount: Math.round((mAfter.LayoutCount ?? 0) - (mBefore.LayoutCount ?? 0)),
      recalcStyleCount: Math.round((mAfter.RecalcStyleCount ?? 0) - (mBefore.RecalcStyleCount ?? 0)),
      layoutDurationMs: round(((mAfter.LayoutDuration ?? 0) - (mBefore.LayoutDuration ?? 0)) * 1000),
      recalcStyleDurationMs: round(((mAfter.RecalcStyleDuration ?? 0) - (mBefore.RecalcStyleDuration ?? 0)) * 1000),
      scriptDurationMs: round(((mAfter.ScriptDuration ?? 0) - (mBefore.ScriptDuration ?? 0)) * 1000),
      nodes: mAfter.Nodes ?? null,
      listeners: mAfter.JSEventListeners ?? null,
      jsHeapUsedMB: mAfter.JSHeapUsedSize ? round(mAfter.JSHeapUsedSize / (1024 * 1024)) : null,
      ...(inner && typeof inner === 'object' ? { detail: inner } : {})
    }
  }

  const clickSelector = async (selector) => {
    const ok = await cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`)
    if (!ok) throw new Error(`Selector not found: ${selector}`)
  }

  /* ---------------------------------------------- 3. Scenario 1: Idle Baseline */
  const idleM0 = await getCdpMetricsMap()
  await cdp.evaluate('window.__perfStartFrames()')
  await sleep(1500)
  const idleFrames = await cdp.evaluate('window.__perfStopFrames()')
  const idleM1 = await getCdpMetricsMap()
  const idleMain = mainInsp ? await mainInsp.evaluate('globalThis.__perfReadMain()', false) : null
  const idleCls = await cdp.evaluate('window.__perfCls')

  report.idleBaseline = {
    windowMs: 1500,
    layoutCountDelta: Math.round((idleM1.LayoutCount ?? 0) - (idleM0.LayoutCount ?? 0)),
    recalcStyleCountDelta: Math.round((idleM1.RecalcStyleCount ?? 0) - (idleM0.RecalcStyleCount ?? 0)),
    scriptDurationMsDelta: round(((idleM1.ScriptDuration ?? 0) - (idleM0.ScriptDuration ?? 0)) * 1000),
    taskDurationMsDelta: round(((idleM1.TaskDuration ?? 0) - (idleM0.TaskDuration ?? 0)) * 1000),
    nodes: idleM1.Nodes ?? null,
    listeners: idleM1.JSEventListeners ?? null,
    jsHeapUsedMB: idleM1.JSHeapUsedSize ? round(idleM1.JSHeapUsedSize / (1024 * 1024)) : null,
    jsHeapTotalMB: idleM1.JSHeapTotalSize ? round(idleM1.JSHeapTotalSize / (1024 * 1024)) : null,
    cls: round(idleCls, 4),
    frames: {
      count: idleFrames.count,
      fps: round(idleFrames.fps, 1),
      p95Ms: round(idleFrames.p95Ms),
      maxMs: round(idleFrames.maxMs),
      over20ms: idleFrames.over20ms
    }
  }
  if (idleMain) {
    report.mainProcess.baseline = {
      rssMB: round(idleMain.rssMB),
      heapUsedMB: round(idleMain.heapUsedMB),
      heapTotalMB: round(idleMain.heapTotalMB),
      eld: idleMain.eld ? {
        p50Ms: round(idleMain.eld.p50Ms),
        p95Ms: round(idleMain.eld.p95Ms),
        maxMs: round(idleMain.eld.maxMs)
      } : null,
      appMetrics: idleMain.appMetrics.map((m) => ({
        type: m.type,
        pid: m.pid,
        workingSetMB: round(m.workingSetMB),
        privateBytesMB: round(m.privateBytesMB),
        percentCPUUsage: round(m.percentCPUUsage)
      }))
    }
  }

  /* ---------------------------------------------- 4. Scenario 2: IPC Latencies */
  report.ipcLatencies = await cdp.evaluate(`(async () => {
    const bench = async (fn, warmupCalls = 1, warmRuns = 5) => {
      let coldMs = null;
      let lastSize = null;
      const t0 = performance.now();
      const first = await fn();
      coldMs = performance.now() - t0;
      lastSize = Array.isArray(first) ? first.length : (first && typeof first === 'object' ? Object.keys(first).length : 0);
      const warmTimes = [];
      for (let i = 0; i < warmRuns; i++) {
        const s = performance.now();
        await fn();
        warmTimes.push(performance.now() - s);
      }
      warmTimes.sort((a, b) => a - b);
      const avg = warmTimes.reduce((s, v) => s + v, 0) / warmTimes.length;
      return {
        coldMs: Number(coldMs.toFixed(2)),
        warmAvgMs: Number(avg.toFixed(2)),
        warmMaxMs: Number(warmTimes[warmTimes.length - 1].toFixed(2)),
        itemCount: lastSize
      };
    };
    const since = Date.now() - 30 * 86400000;
    const workspaceDir = ${JSON.stringify(workspaceDir)};
    return {
      tasksList: await bench(() => window.agentdeck.tasks.list()),
      issuesList: await bench(() => window.agentdeck.issues.list()),
      heroEvents2000: await bench(() => window.agentdeck.tasks.events('task_hero_large', 0)),
      runtimesSnapshot: await bench(() => window.agentdeck.runtimes.snapshot()),
      analyticsSummary: await bench(() => window.agentdeck.analytics.summary({ since })),
      settingsGet: await bench(() => window.agentdeck.settings.get()),
      workspaceListEntries: await bench(() => window.agentdeck.workspace.listEntries(workspaceDir, '')),
      worktreesInspect: await bench(() => window.agentdeck.worktrees.inspect())
    };
  })()`)

  /* ---------------------------------------------- 5. Scenario 3: View Switches, Board (120), Palette, Theme */
  const viewResults = []
  const waitUntil = async (expr, timeoutMs = 8000) => {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      if (await cdp.evaluate(expr)) return true
      await sleep(25)
    }
    return false
  }

  for (const [label, checkExpr] of [
    ['看板', '!!document.querySelector(".board-toolbar")'],
    ['工作区', 'document.querySelector(".app")?.getAttribute("data-view") === "workspaces" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['Agent', 'document.querySelector(".app")?.getAttribute("data-view") === "agents" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['自动化', 'document.querySelector(".app")?.getAttribute("data-view") === "automation" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['扩展', 'document.querySelector(".app")?.getAttribute("data-view") === "skills" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['用量', 'document.querySelector(".app")?.getAttribute("data-view") === "usage" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['设置', 'document.querySelector(".app")?.getAttribute("data-view") === "settings" && (document.querySelector("main.main")?.childElementCount ?? 0) > 0'],
    ['工作台', 'document.querySelector(".app")?.getAttribute("data-view") === "issues"']
  ]) {
    viewResults.push(await measureAction(`nav:${label}`, async () => {
      await clickSelector(`aside.rail-sidebar button[aria-label="${label}"]`)
      await waitUntil(checkExpr)
    }))
  }

  // BoardView all 120 cards
  const boardAllOpen = await measureAction('board:all_120_cards', async () => {
    await clickSelector('aside.rail-sidebar button[aria-label="看板"]')
    await waitUntil('!!document.querySelector(".board-toolbar")')
    const clickedAll = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.issues-scopes button')].find((b) => b.textContent?.trim() === '全部');
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    if (!clickedAll) throw new Error('Board "全部" time-scope button not found')
    await waitUntil('document.querySelectorAll("article.board-card").length >= 100')
    return { cardCount: await cdp.evaluate('document.querySelectorAll("article.board-card").length') }
  })

  // Scroll BoardView
  await cdp.evaluate('window.__perfStartFrames()')
  const boardScrollM0 = await getCdpMetricsMap()
  const boardScrollInfo = await cdp.evaluate(`(async () => {
    const cards = document.querySelector("article.board-card");
    let scroller = cards?.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) break;
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.body) {
      scroller = [...document.querySelectorAll('.board-col-list, .board-columns, .tasks-column, main.main')]
        .find((el) => el.scrollHeight > el.clientHeight + 20) || document.documentElement;
    }
    const maxScroll = Math.max(200, scroller.scrollHeight - scroller.clientHeight);
    for (let i = 1; i <= 40; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const p = i <= 20 ? i / 20 : (40 - i) / 20;
      scroller.scrollTop = Math.round(maxScroll * p);
    }
    return { maxScroll, scrollerClass: scroller.className || scroller.tagName };
  })()`)
  const boardScrollM1 = await getCdpMetricsMap()
  const boardScrollFrames = await cdp.evaluate('window.__perfStopFrames()')

  // Command Palette open + search
  const paletteOpen = await measureAction('palette:open_and_search', async () => {
    await clickSelector('.app-titlebar-cmd')
    await waitUntil('!!document.querySelector(".palette-input")')
    await cdp.evaluate('document.querySelector(".palette-input")?.focus()')
    await cdp.send('Input.insertText', { text: 'Hero' })
    await waitUntil('document.querySelectorAll(".palette-item").length > 0')
    return { resultCount: await cdp.evaluate('document.querySelectorAll(".palette-item").length') }
  })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitUntil('!document.querySelector(".palette-input")')

  // Theme Toggle dark -> light -> dark
  const themeToLight = await measureAction('theme:dark_to_light', async () => {
    await clickSelector('button.rail-theme-btn')
    await waitUntil('document.documentElement.classList.contains("light")')
  })
  const themeToDark = await measureAction('theme:light_to_dark', async () => {
    await clickSelector('button.rail-theme-btn')
    await waitUntil('!document.documentElement.classList.contains("light")')
  })

  report.interactions = {
    viewSwitches: viewResults,
    boardAll120: boardAllOpen,
    boardScroll: {
      ...boardScrollInfo,
      frames: {
        count: boardScrollFrames.count,
        fps: round(boardScrollFrames.fps, 1),
        p50Ms: round(boardScrollFrames.p50Ms),
        p95Ms: round(boardScrollFrames.p95Ms),
        maxMs: round(boardScrollFrames.maxMs),
        over20ms: boardScrollFrames.over20ms,
        over50ms: boardScrollFrames.over50ms
      },
      layoutCount: Math.round((boardScrollM1.LayoutCount ?? 0) - (boardScrollM0.LayoutCount ?? 0)),
      recalcStyleCount: Math.round((boardScrollM1.RecalcStyleCount ?? 0) - (boardScrollM0.RecalcStyleCount ?? 0))
    },
    palette: paletteOpen,
    themeToggle: { toLight: themeToLight, toDark: themeToDark }
  }

  /* ---------------------------------------------- 6. Scenario 4: Heavy TaskDetail (2000 events / 40 turns + Diff) */
  const heroOpen = await measureAction('taskDetail:open_2000_events', async () => {
    const clicked = await cdp.evaluate(`(() => {
      const card = document.querySelector('article.board-card[data-task-id="task_hero_large"] .board-card-open')
        || document.querySelector('article.board-card[data-task-id="task_hero_large"]');
      if (!card) return false;
      card.click();
      return true;
    })()`)
    if (!clicked) throw new Error('Hero task card not found on BoardView')
    await waitUntil('document.querySelectorAll(".turn").length >= 10')
    return { turnRows: await cdp.evaluate('document.querySelectorAll(".turn").length') }
  })

  // Timeline scroll sweep
  await cdp.evaluate('window.__perfStartFrames()')
  const tlM0 = await getCdpMetricsMap()
  const tlScrollInfo = await cdp.evaluate(`(async () => {
    let scroller = document.querySelector('.log.chat');
    if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 20) {
      let cur = document.querySelector('.turn')?.parentElement;
      while (cur && cur !== document.body) {
        const s = getComputedStyle(cur);
        if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 20) {
          scroller = cur;
          break;
        }
        cur = cur.parentElement;
      }
    }
    if (!scroller) return { found: false };
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    for (let i = 1; i <= 45; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const p = i <= 22 ? 1 - i / 22 : (i - 22) / 23;
      scroller.scrollTop = Math.round(maxScroll * p);
    }
    return { found: true, maxScroll, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollerClass: scroller.className };
  })()`)
  const tlM1 = await getCdpMetricsMap()
  const tlFrames = await cdp.evaluate('window.__perfStopFrames()')

  // RightDrawer Files + Props
  const drawerFiles = await measureAction('drawer:open_files_diff', async () => {
    const ok = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-drawer-triggers button')].find((b) => b.textContent?.includes('文件'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    if (!ok) throw new Error('RightDrawer 文件 trigger not found')
    await waitUntil('!!document.querySelector("#wb-right-drawer")')
    return { hasDiffOrFiles: await cdp.evaluate('!!document.querySelector("#wb-right-drawer")') }
  })

  const drawerProps = await measureAction('drawer:switch_props', async () => {
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-drawer-triggers button')].find((b) => b.textContent?.includes('属性'));
      btn?.click();
    })()`)
    await waitUntil('!!document.querySelector("#wb-right-drawer")')
  })

  const drawerClose = await measureAction('drawer:close', async () => {
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-drawer-triggers button')].find((b) => b.textContent?.includes('属性'));
      btn?.click();
    })()`)
    await waitUntil('!document.querySelector("#wb-right-drawer")')
  })

  report.interactions.heavyTaskDetail = {
    open: heroOpen,
    timelineScroll: {
      ...tlScrollInfo,
      frames: {
        count: tlFrames.count,
        fps: round(tlFrames.fps, 1),
        p50Ms: round(tlFrames.p50Ms),
        p95Ms: round(tlFrames.p95Ms),
        maxMs: round(tlFrames.maxMs),
        over20ms: tlFrames.over20ms,
        over50ms: tlFrames.over50ms
      },
      layoutCount: Math.round((tlM1.LayoutCount ?? 0) - (tlM0.LayoutCount ?? 0)),
      recalcStyleCount: Math.round((tlM1.RecalcStyleCount ?? 0) - (tlM0.RecalcStyleCount ?? 0)),
      layoutDurationMs: round(((tlM1.LayoutDuration ?? 0) - (tlM0.LayoutDuration ?? 0)) * 1000),
      recalcStyleDurationMs: round(((tlM1.RecalcStyleDuration ?? 0) - (tlM0.RecalcStyleDuration ?? 0)) * 1000)
    },
    drawerFiles,
    drawerProps,
    drawerClose
  }

  /* ---------------------------------------------- 7. Scenario 5: Live High-Frequency Streaming Burst */
  const canStream = mainInsp && report.mainProcess.baseline && report.mainProcess.setup?.hasElectron
  if (canStream) {
    const streamCheck = await mainInsp.evaluate(`(() => {
      const mod = process.getBuiltinModule?.('node:module');
      const electron = mod?._load?.('electron', null, false) || process.mainModule?.require?.('electron') || globalThis.require?.('electron');
      const win = electron?.BrowserWindow?.getAllWindows?.()?.[0];
      return { hasWin: !!win };
    })()`, false)

    if (streamCheck?.hasWin) {
      // Snapshot pre-stream ELD baseline
      await mainInsp.evaluate('globalThis.__perfReadMain()', false)
      const stLtBefore = await readLongTaskCount()
      const stM0 = await getCdpMetricsMap()
      await cdp.evaluate('window.__perfStartFrames()')

      const streamResult = await mainInsp.evaluate(`(async () => {
        const mod = process.getBuiltinModule?.('node:module');
        const electron = mod?._load?.('electron', null, false) || process.mainModule?.require?.('electron') || globalThis.require?.('electron');
        const win = electron.BrowserWindow.getAllWindows()[0];
        const t0 = performance.now();
        for (let i = 1; i <= 200; i++) {
          const seq = 2000 + i;
          const mod = i % 3;
          const event = mod === 0
            ? { v: 1, version: 1, seq, ts: Date.now(), kind: 'thinking', text: 'Streaming reasoning chunk #' + i + ' checking incremental merge...' }
            : mod === 1
              ? { v: 1, version: 1, seq, ts: Date.now(), kind: 'tool', text: 'Read src/module-0' + ((i % 9) + 1) + '.ts', data: { phase: 'call', tool: 'read', file: 'src/module-01.ts' } }
              : { v: 1, version: 1, seq, ts: Date.now(), kind: 'text', text: 'Streaming output token batch **#' + i + '** with ' + String.fromCharCode(96) + 'inline_code(' + i + ')' + String.fromCharCode(96) + '\\n' };
          win.webContents.send('task:event', { taskId: 'task_hero_large', event });
          await new Promise((r) => setTimeout(r, 10));
        }
        return { sent: 200, sendElapsedMs: performance.now() - t0 };
      })()`, true)

      await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const stFrames = await cdp.evaluate('window.__perfStopFrames()')
      const stM1 = await getCdpMetricsMap()
      const stLts = await cdp.evaluate(`window.__perfLongTasks.slice(${stLtBefore})`)
      const stMain = await mainInsp.evaluate('globalThis.__perfReadMain()', false)

      report.streamingBurst = {
        skipped: false,
        eventsSent: streamResult.sent,
        sendElapsedMs: round(streamResult.sendElapsedMs),
        frames: {
          count: stFrames.count,
          fps: round(stFrames.fps, 1),
          p50Ms: round(stFrames.p50Ms),
          p95Ms: round(stFrames.p95Ms),
          maxMs: round(stFrames.maxMs),
          over20ms: stFrames.over20ms,
          over50ms: stFrames.over50ms
        },
        longTasks: {
          count: stLts.length,
          maxMs: round(stLts.reduce((m, x) => Math.max(m, x.duration), 0)),
          totalMs: round(stLts.reduce((s, x) => s + x.duration, 0))
        },
        layoutCount: Math.round((stM1.LayoutCount ?? 0) - (stM0.LayoutCount ?? 0)),
        recalcStyleCount: Math.round((stM1.RecalcStyleCount ?? 0) - (stM0.RecalcStyleCount ?? 0)),
        scriptDurationMs: round(((stM1.ScriptDuration ?? 0) - (stM0.ScriptDuration ?? 0)) * 1000),
        mainEldDuringStream: stMain?.eld ? {
          p50Ms: round(stMain.eld.p50Ms),
          p95Ms: round(stMain.eld.p95Ms),
          maxMs: round(stMain.eld.maxMs)
        } : null
      }
    } else {
      report.streamingBurst = { skipped: true, reason: 'BrowserWindow not accessible from Main Inspector' }
    }
  } else {
    report.streamingBurst = { skipped: true, reason: 'Main Node Inspector unavailable or Electron module inaccessible' }
  }

  /* ---------------------------------------------- 8. Scenario 6: Memory Leak & Retention (5 Cycles + GC) */
  // Close open tabs & return to 工作台 before taking GC baseline
  await cdp.evaluate(`(() => {
    for (const btn of [...document.querySelectorAll('.tab-bar .tab-close')]) btn.click();
  })()`)
  await waitUntil('document.querySelectorAll(".tab-bar .tab-close").length === 0')
  await clickSelector('aside.rail-sidebar button[aria-label="工作台"]')
  await waitUntil('document.querySelector(".app")?.getAttribute("data-view") === "issues" && !document.querySelector(".log.chat")')
  await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
  await sleep(150)

  await cdp.send('HeapProfiler.collectGarbage')
  await sleep(200)
  await cdp.send('HeapProfiler.collectGarbage')
  await sleep(150)

  const gcBeforeM = await getCdpMetricsMap()
  const gcBeforeMain = mainInsp ? await mainInsp.evaluate('globalThis.__perfReadMain()', false) : null

  for (let cycle = 1; cycle <= 5; cycle++) {
    await clickSelector('aside.rail-sidebar button[aria-label="看板"]')
    await waitUntil('!!document.querySelector(".board-toolbar")')
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.issues-scopes button')].find((b) => b.textContent?.trim() === '全部');
      btn?.click();
    })()`)
    await waitUntil('document.querySelectorAll("article.board-card").length >= 100')

    // Open hero task + drawer
    await cdp.evaluate(`document.querySelector('article.board-card[data-task-id="task_hero_large"] .board-card-open')?.click()`)
    await waitUntil('document.querySelectorAll(".turn").length >= 10')
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-drawer-triggers button')].find((b) => b.textContent?.includes('文件'));
      btn?.click();
    })()`)
    await waitUntil('!!document.querySelector("#wb-right-drawer")')
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-drawer-triggers button')].find((b) => b.textContent?.includes('文件'));
      btn?.click();
    })()`)

    // Open 2 more tasks via board
    for (const tid of ['task_today_01', 'task_today_02']) {
      await clickSelector('aside.rail-sidebar button[aria-label="看板"]')
      await waitUntil('!!document.querySelector(".board-toolbar")')
      await cdp.evaluate(`(() => {
        const card = document.querySelector('article.board-card[data-task-id="${tid}"] .board-card-open')
          || document.querySelector('article.board-card[data-task-id="${tid}"]');
        card?.click();
      })()`)
      await waitUntil('document.querySelector(".app")?.getAttribute("data-view") === "detail"')
    }

    // Close all opened tabs
    await cdp.evaluate(`(() => {
      for (const btn of [...document.querySelectorAll('.tab-bar .tab-close')]) btn.click();
    })()`)
    await waitUntil('document.querySelectorAll(".tab-bar .tab-close").length === 0')

    // Visit Usage + Settings + back to 工作台
    await clickSelector('aside.rail-sidebar button[aria-label="用量"]')
    await waitUntil('document.querySelector(".app")?.getAttribute("data-view") === "usage"')
    await clickSelector('aside.rail-sidebar button[aria-label="设置"]')
    await waitUntil('document.querySelector(".app")?.getAttribute("data-view") === "settings"')
    await clickSelector('aside.rail-sidebar button[aria-label="工作台"]')
    await waitUntil('document.querySelector(".app")?.getAttribute("data-view") === "issues" && !document.querySelector(".log.chat")')
  }

  await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
  await sleep(200)
  await cdp.send('HeapProfiler.collectGarbage')
  await sleep(300)
  await cdp.send('HeapProfiler.collectGarbage')
  await sleep(200)

  const gcAfterM = await getCdpMetricsMap()
  const gcAfterMain = mainInsp ? await mainInsp.evaluate('globalThis.__perfReadMain()', false) : null

  const heapBeforeMB = (gcBeforeM.JSHeapUsedSize ?? 0) / (1024 * 1024)
  const heapAfterMB = (gcAfterM.JSHeapUsedSize ?? 0) / (1024 * 1024)
  const nodesBefore = gcBeforeM.Nodes ?? 0
  const nodesAfter = gcAfterM.Nodes ?? 0
  const listenersBefore = gcBeforeM.JSEventListeners ?? 0
  const listenersAfter = gcAfterM.JSEventListeners ?? 0

  report.memoryRetention = {
    cycles: 5,
    renderer: {
      heapBeforeMB: round(heapBeforeMB),
      heapAfterMB: round(heapAfterMB),
      heapDeltaMB: round(heapAfterMB - heapBeforeMB),
      nodesBefore,
      nodesAfter,
      nodesDelta: nodesAfter - nodesBefore,
      listenersBefore,
      listenersAfter,
      listenersDelta: listenersAfter - listenersBefore
    },
    main: gcBeforeMain && gcAfterMain ? {
      heapBeforeMB: round(gcBeforeMain.heapUsedMB),
      heapAfterMB: round(gcAfterMain.heapUsedMB),
      heapDeltaMB: round(gcAfterMain.heapUsedMB - gcBeforeMain.heapUsedMB),
      rssBeforeMB: round(gcBeforeMain.rssMB),
      rssAfterMB: round(gcAfterMain.rssMB),
      rssDeltaMB: round(gcAfterMain.rssMB - gcBeforeMain.rssMB)
    } : null
  }

  report.pageErrors = [...pageErrors]

  /* ---------------------------------------------- Threshold Checks */
  if (pageErrors.length > 0) report.failures.push(`Renderer had ${pageErrors.length} console/runtime errors`)
  if (!report.startup.splashRemoved) report.failures.push('Splash video/overlay was not torn down after ready')
  if ((report.startup.interactiveMs ?? 0) > 15_000) report.failures.push(`Cold startup too slow: ${report.startup.interactiveMs} ms`)
  if ((report.memoryRetention.renderer.heapDeltaMB ?? 0) > 30) report.failures.push(`Renderer heap leak after GC: +${report.memoryRetention.renderer.heapDeltaMB} MB`)
  if ((report.memoryRetention.renderer.nodesDelta ?? 0) > 1500) report.failures.push(`Renderer DOM node leak: +${report.memoryRetention.renderer.nodesDelta} nodes`)
  if ((report.memoryRetention.renderer.listenersDelta ?? 0) > 500) report.failures.push(`Renderer listener leak: +${report.memoryRetention.renderer.listenersDelta} listeners`)

  const allMeasuredActions = [
    ...viewResults,
    boardAllOpen,
    paletteOpen,
    themeToLight,
    themeToDark,
    heroOpen,
    drawerFiles,
    drawerProps,
    drawerClose
  ]
  for (const act of allMeasuredActions) {
    if ((act.longTasks?.maxMs ?? 0) > 150) {
      report.warnings.push(`Long Task > 150ms during ${act.name}: max=${act.longTasks.maxMs}ms (wall=${act.wallMs}ms)`)
    }
  }
  if ((boardScrollFrames.fps ?? 60) < 45) report.warnings.push(`Board scroll FPS below 45: ${round(boardScrollFrames.fps, 1)} fps`)
  if ((tlFrames.fps ?? 60) < 45) report.warnings.push(`TaskDetail timeline scroll FPS below 45: ${round(tlFrames.fps, 1)} fps`)
  if (!report.streamingBurst.skipped && (report.streamingBurst.frames?.fps ?? 60) < 45) {
    report.warnings.push(`Streaming burst FPS below 45: ${report.streamingBurst.frames.fps} fps`)
  }
  for (const [k, v] of Object.entries(report.ipcLatencies)) {
    if ((v?.warmAvgMs ?? 0) > 50) report.warnings.push(`Slow warm IPC ${k}: avg=${v.warmAvgMs}ms (cold=${v.coldMs}ms)`)
  }
} catch (err) {
  report.failures.push(err?.message ?? String(err))
  report.pageErrors = [...pageErrors]
  if (childLog.trim()) report.childLogTail = childLog.slice(-2000)
} finally {
  await cleanup()
}

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2))
}

console.log('══ AgentDeck Live Electron Runtime Performance Report ══')
console.log(`Startup: cdp=${report.startup.cdpAttachMs}ms, dom=${report.startup.domReadyMs}ms, interactive=${report.startup.interactiveMs}ms, FCP=${report.startup.navigation?.firstContentfulPaintMs}ms, splashRemoved=${report.startup.splashRemoved}`)
console.log(`Idle Baseline (1.5s): nodes=${report.idleBaseline.nodes}, listeners=${report.idleBaseline.listeners}, heap=${report.idleBaseline.jsHeapUsedMB}/${report.idleBaseline.jsHeapTotalMB}MB, layoutDelta=${report.idleBaseline.layoutCountDelta}, styleDelta=${report.idleBaseline.recalcStyleCountDelta}, fps=${report.idleBaseline.frames?.fps}`)
if (report.mainProcess.baseline) {
  console.log(`Main Process: rss=${report.mainProcess.baseline.rssMB}MB, heap=${report.mainProcess.baseline.heapUsedMB}MB, ELD p50/p95/max=${report.mainProcess.baseline.eld?.p50Ms}/${report.mainProcess.baseline.eld?.p95Ms}/${report.mainProcess.baseline.eld?.maxMs}ms`)
}
console.log('IPC Latencies (cold / warmAvg / max):')
for (const [name, stat] of Object.entries(report.ipcLatencies)) {
  console.log(`  - ${name}: ${stat.coldMs}ms / ${stat.warmAvgMs}ms / ${stat.warmMaxMs}ms (items=${stat.itemCount})`)
}
console.log('View & UI Actions (wallMs / longTasks max / nodes):')
for (const act of [
  ...(report.interactions.viewSwitches ?? []),
  report.interactions.boardAll120,
  report.interactions.palette,
  report.interactions.themeToggle?.toLight,
  report.interactions.themeToggle?.toDark,
  report.interactions.heavyTaskDetail?.open,
  report.interactions.heavyTaskDetail?.drawerFiles,
  report.interactions.heavyTaskDetail?.drawerProps,
  report.interactions.heavyTaskDetail?.drawerClose
].filter(Boolean)) {
  console.log(`  - ${act.name}: ${act.wallMs}ms (LT=${act.longTasks.count} max=${act.longTasks.maxMs}ms, layout=${act.layoutCount}, style=${act.recalcStyleCount}, nodes=${act.nodes})`)
}
if (report.interactions.boardScroll) {
  const f = report.interactions.boardScroll.frames
  console.log(`Board Scroll (120 cards): ${f.fps} fps (p50=${f.p50Ms}ms, p95=${f.p95Ms}ms, max=${f.maxMs}ms, >20ms=${f.over20ms}, >50ms=${f.over50ms})`)
}
if (report.interactions.heavyTaskDetail?.timelineScroll) {
  const f = report.interactions.heavyTaskDetail.timelineScroll.frames
  console.log(`Timeline Scroll (40 turns / 2000 events): ${f.fps} fps (p50=${f.p50Ms}ms, p95=${f.p95Ms}ms, max=${f.maxMs}ms, >20ms=${f.over20ms}, >50ms=${f.over50ms})`)
}
if (report.streamingBurst.frames && !report.streamingBurst.skipped) {
  const sb = report.streamingBurst
  console.log(`Live Streaming Burst (200 events): ${sb.frames.fps} fps (p95=${sb.frames.p95Ms}ms, max=${sb.frames.maxMs}ms, >50ms=${sb.frames.over50ms}, LT=${sb.longTasks.count}/${sb.longTasks.maxMs}ms, layout=${sb.layoutCount}, style=${sb.recalcStyleCount})`)
} else if (report.streamingBurst.reason) {
  console.log(`Live Streaming Burst: SKIPPED (${report.streamingBurst.reason})`)
}
if (report.memoryRetention.renderer) {
  const mr = report.memoryRetention.renderer
  console.log(`GC Retention (5 cycles): renderer heap ${mr.heapBeforeMB}→${mr.heapAfterMB}MB (${mr.heapDeltaMB >= 0 ? '+' : ''}${mr.heapDeltaMB}MB), nodes ${mr.nodesBefore}→${mr.nodesAfter} (${mr.nodesDelta >= 0 ? '+' : ''}${mr.nodesDelta}), listeners ${mr.listenersBefore}→${mr.listenersAfter} (${mr.listenersDelta >= 0 ? '+' : ''}${mr.listenersDelta})`)
}
if (report.warnings.length) {
  console.log('\n⚠ Warnings:')
  for (const w of report.warnings) console.log(`  - ${w}`)
}
if (report.failures.length) {
  console.error('\n❌ Failures:')
  for (const f of report.failures) console.error(`  - ${f}`)
  if (report.pageErrors.length) console.error('Page Errors:', report.pageErrors)
  if (report.childLogTail) console.error('Electron log tail:\n', report.childLogTail)
  process.exitCode = 1
} else {
  console.log('\n✅ LIVE RUNTIME PERFORMANCE CHECK PASSED (0 failures)')
}
