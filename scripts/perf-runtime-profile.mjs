/**
 * CPU profile：渲染进程与主进程各采一份，按 sourcemap 归到 src 函数。
 * 行号需要带 sourcemap 的构建：npx electron-vite build --sourcemap
 * 不含 sidecar 进程（tasks:events 的读盘在那里发生）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { round, sleep } from './perf-runtime-cdp.mjs'
import { switching, typing } from './perf-runtime-scenarios.mjs'
import { TASK_A } from './perf-runtime-seed.mjs'

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function decodeMappings(mappings) {
  let source = 0
  let sourceLine = 0
  let sourceColumn = 0
  let name = 0
  return mappings.split(';').map((line) => {
    let generated = 0
    const segments = []
    for (const part of line.split(',')) {
      if (!part) continue
      const values = []
      let value = 0
      let shift = 0
      for (const ch of part) {
        const digit = BASE64.indexOf(ch)
        value += (digit & 31) << shift
        if (digit & 32) { shift += 5; continue }
        values.push(value & 1 ? -(value >>> 1) : value >>> 1)
        value = 0
        shift = 0
      }
      generated += values[0]
      if (values.length < 4) continue
      source += values[1]
      sourceLine += values[2]
      sourceColumn += values[3]
      if (values.length > 4) name += values[4]
      segments.push([generated, source, sourceLine])
    }
    return segments
  })
}

function createResolver(root) {
  const maps = new Map()
  const load = (url) => {
    if (maps.has(url)) return maps.get(url)
    let entry = null
    try {
      const file = url.startsWith('file:') ? fileURLToPath(url) : url
      const raw = JSON.parse(fs.readFileSync(`${file}.map`, 'utf8'))
      entry = { lines: decodeMappings(raw.mappings), sources: raw.sources.map((s) => path.relative(root, path.resolve(path.dirname(file), s)).replaceAll('\\', '/')) }
    } catch { /* 无 sourcemap */ }
    maps.set(url, entry)
    return entry
  }
  return (frame) => {
    const map = frame.url ? load(frame.url) : null
    const segments = map?.lines[frame.lineNumber]
    if (!segments?.length) return null
    let found = segments[0]
    for (const segment of segments) {
      if (segment[0] > frame.columnNumber) break
      found = segment
    }
    return { file: map.sources[found[1]], line: found[2] + 1 }
  }
}

// 按离叶子最近的 src 帧归类：只剔除读写盘/序列化本身，事务里的 Issue 投影等计算仍参与排名。
const EXCLUDED = [
  ['存储落盘', (nearest) => /src\/main\/(persistence|event-log)\.ts$/.test(nearest.file) && !/^(read|readEvents|count|refresh)$/.test(nearest.name)
    || /src\/main\/store\.ts$/.test(nearest.file) && /^(saveIndex|flush|flushSnapshotsLocked)$/.test(nearest.name)],
  ['切换重读', (nearest, stack) => /src\/main\/(store|event-log)\.ts$/.test(nearest.file) && /^(read|readEvents|refresh|count)$/.test(nearest.name)
    || /src\/main\/sidecar\.ts$/.test(nearest.file) && nearest.name === 'request'
    || stack.some((frame) => /taskEventsController\.ts$/.test(frame.file ?? '') && frame.name === 'refresh')],
  ['输入框布局', (nearest) => /useTextareaAutosize\.ts$/.test(nearest.file)]
]

function analyze(profile, resolve) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parent = new Map()
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
  const described = new Map()
  const describe = (node) => {
    let info = described.get(node.id)
    if (info) return info
    const { functionName, url, lineNumber, columnNumber } = node.callFrame
    const name = functionName || '(anonymous)'
    const mapped = resolve(node.callFrame)
    const app = !!mapped && mapped.file.startsWith('src/')
    const library = mapped?.file.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]
    info = app
      ? { app, name, file: mapped.file, key: `${name} ${mapped.file}:${mapped.line}` }
      : { app, name, file: mapped?.file ?? url, key: library ? `[${library}]` : url ? `${name} ${path.basename(url)}:${lineNumber + 1}:${columnNumber}` : name }
    described.set(node.id, info)
    return info
  }
  const attributed = new Map()
  const excluded = {}
  let busy = 0
  profile.samples.forEach((id, i) => {
    const ms = (profile.timeDeltas[i + 1] ?? 0) / 1000
    const leaf = describe(nodes.get(id))
    if (leaf.name === '(idle)' || leaf.name === '(root)' || ms <= 0) return
    busy += ms
    const stack = []
    for (let current = id; current !== undefined; current = parent.get(current)) stack.push(describe(nodes.get(current)))
    const nearest = stack.find((frame) => frame.app)
    const category = nearest && EXCLUDED.find(([, match]) => match(nearest, stack))?.[0]
    if (category) { excluded[category] = (excluded[category] ?? 0) + ms; return }
    const key = (nearest ?? leaf).key
    attributed.set(key, (attributed.get(key) ?? 0) + ms)
  })
  return { busy, excluded, attributed }
}

/** 渲染进程 trace：按线程归并各类事件的自身耗时，拆开 CPU profile 里的 (program)。 */
function analyzeTrace(events, rendererPid) {
  const threads = new Map()
  for (const e of events) if (e.pid === rendererPid && e.ph === 'M' && e.name === 'thread_name') threads.set(e.tid, e.args.name)
  const byThread = new Map()
  for (const e of events) {
    if (e.pid !== rendererPid || e.ph !== 'X' || !e.dur) continue
    const thread = (threads.get(e.tid) ?? 'other').replace(/(TileWorker|Worker).*$/, '$1')
    const key = `${thread}|${e.tid}`
    if (!byThread.has(key)) byThread.set(key, [])
    byThread.get(key).push(e)
  }
  const totals = new Map()
  for (const [key, list] of byThread) {
    const thread = key.split('|')[0]
    list.sort((a, b) => a.ts - b.ts || b.dur - a.dur)
    const stack = []
    const self = new Map()
    for (const event of list) {
      while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= event.ts) stack.pop()
      const parent = stack.at(-1)
      if (parent) self.set(parent, self.get(parent) - event.dur)
      self.set(event, event.dur)
      stack.push(event)
    }
    for (const [event, us] of self) {
      const name = `${thread} · ${event.name}`
      totals.set(name, (totals.get(name) ?? 0) + Math.max(0, us) / 1000)
    }
  }
  return [...totals].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, ms]) => ({ name, ms: round(ms) }))
}

async function startTrace(cdp) {
  const events = []
  const off = cdp.on('Tracing.dataCollected', (p) => { for (const event of p.value) events.push(event) })
  await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'toplevel', '__metadata'] } })
  return async () => {
    let finish
    const done = new Promise((resolve) => { finish = resolve })
    const offDone = cdp.on('Tracing.tracingComplete', () => finish())
    await cdp.send('Tracing.end')
    await done
    off()
    offDone()
    return events
  }
}

const ranked = (attributed, busy, limit) => [...attributed].sort((a, b) => b[1] - a[1]).slice(0, limit)
  .map(([fn, ms]) => ({ fn, ms: round(ms), pctOfBusy: round((ms / busy) * 100, 1) }))
const isAppEntry = (key) => / src\/[^ ]+:\d+$/.test(key)

export async function profileScenarios(app, root) {
  const resolve = createResolver(root)
  const hasMaps = fs.readdirSync(path.join(root, 'out', 'renderer', 'assets')).some((f) => f.endsWith('.js.map'))
  const targets = { renderer: app.cdp, main: app.main }
  const { rendererPid } = await app.main.evaluate('globalThis.__pp.window()', false)
  const result = { sourcemaps: hasMaps, note: '占比以该进程该场景测量窗口内的非空闲采样为分母；含探针与 profiler 自身开销', scenarios: {} }
  const total = new Map()
  const appOnly = new Map()
  let totalBusy = 0
  let stopTrace = null
  let current = null
  const hooks = {
    begin: async () => {
      stopTrace = await startTrace(app.cdp)
      for (const client of Object.values(targets)) {
        await client.send('Profiler.enable')
        await client.send('Profiler.setSamplingInterval', { interval: 500 })
        await client.send('Profiler.start')
      }
    },
    end: async () => {
      const profiles = {}
      for (const [processName, client] of Object.entries(targets)) profiles[processName] = (await client.send('Profiler.stop')).profile
      // 渲染进程刷新后 pid 可能改变，结束时再取一次。
      const pid = (await app.main.evaluate('globalThis.__pp.window()', false)).rendererPid
      result.scenarios[current] = { rendererTrace: analyzeTrace(await stopTrace(), pid || rendererPid) }
      for (const [processName, profile] of Object.entries(profiles)) {
        const { busy, excluded, attributed } = analyze(profile, resolve)
        totalBusy += busy
        for (const [key, ms] of attributed) {
          const merged = `${processName} · ${key}`
          total.set(merged, (total.get(merged) ?? 0) + ms)
          if (isAppEntry(key)) appOnly.set(merged, (appOnly.get(merged) ?? 0) + ms)
        }
        result.scenarios[current][processName] = {
          busyMs: round(busy),
          excludedMs: Object.fromEntries(Object.entries(excluded).map(([name, ms]) => [name, round(ms)])),
          top: ranked(attributed, busy, 15)
        }
      }
    }
  }
  const workloads = {
    打字落盘: () => typing(app, { chars: 100, modes: ['store'], hooks }),
    切换: () => switching(app, { rounds: 1, hooks }),
    // 切换负载最后停在 A 的详情页。
    运行态静置: async () => {
      await app.main.evaluate(`globalThis.__pp.pushStatus('${TASK_A}', 'running')`, false)
      await sleep(1000)
      await hooks.begin()
      await sleep(5000)
      await hooks.end()
      await app.main.evaluate(`globalThis.__pp.pushStatus('${TASK_A}', 'done')`, false)
    }
  }
  for (const [label, workload] of Object.entries(workloads)) {
    current = label
    await workload()
  }
  result.busyMs = round(totalBusy)
  result.topAll = ranked(total, totalBusy, 20)
  result.topApp = ranked(appOnly, totalBusy, 12)
  return result
}
