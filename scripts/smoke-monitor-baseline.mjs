import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { installDeterminism, runScenarios } from './monitor-baseline/harness.mjs'
import { createMonitorRuntime } from './monitor-baseline/monitor-runtime.mjs'

for (const key of Object.keys(process.env)) if (key.startsWith('AGENTDECK_')) delete process.env[key]
Object.assign(process.env, { AGENTDECK_TURN_IDLE_MS: '5000', AGENTDECK_TURN_CAP_MS: '5000', AGENTDECK_RETRY_DELAY_MS: '0', AGENTDECK_BG_WAIT_CAP_MS: '1000' })
const root = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const option = (name, fallback) => { const index = args.indexOf(name); return index === -1 ? fallback : args[index + 1] }
const mode = option('--mode', 'off')
const faults = option('--faults', undefined)
if (!['off', 'shadow'].includes(mode) || (faults && !['sink-throw', 'ring-full', 'duplicate-signal'].includes(faults)) || (faults && mode !== 'shadow')) throw new Error('Invalid mode or faults')
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-monitor-build-'))
try {
  const entries = ['child-wait', 'dispatch-ack', 'execution-kernel', 'runner', 'store', 'task-service', 'zcode', 'monitor']
  const input = (entry) => path.join(root, entry === 'monitor' ? 'src/main/execution/monitor/index.ts' : entry === 'zcode' ? 'src/main/backends/zcode.ts' : entry === 'runner' || entry === 'store' || entry === 'task-service' ? `src/main/${entry}.ts` : `src/main/execution/${entry}.ts`)
  await build({ entryPoints: entries.map(input), outdir: directory, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  installDeterminism()
  const require = createRequire(import.meta.url)
  const modules = Object.assign({}, ...entries.map((entry) => require(path.join(directory, entry === 'monitor' ? 'execution/monitor/index.js' : entry === 'zcode' ? 'backends/zcode.js' : entry === 'runner' || entry === 'store' || entry === 'task-service' ? `${entry}.js` : `execution/${entry}.js`))))
  const first = await runScenarios(modules)
  const second = await runScenarios(modules)
  assert.deepEqual(first, second, 'two in-process off runs differ')
  let traces
  if (mode === 'shadow') {
    const runtime = createMonitorRuntime(modules.MonitorManager, faults)
    const shadow = await runScenarios(modules, runtime)
    runtime.verify()
    assert.deepEqual(shadow, first, 'shadow and off business surfaces differ')
    const repeat = createMonitorRuntime(modules.MonitorManager, faults)
    const shadowAgain = await runScenarios(modules, repeat)
    repeat.verify()
    assert.deepEqual(shadowAgain, first, 'second shadow and off business surfaces differ')
    assert.deepEqual(runtime.traces, repeat.traces, 'shadow traces differ')
    traces = runtime.traces
    for (const id of ['S03-expire', 'S04-idle-retry', 'S04-sendnow-ok']) assert(JSON.parse(traces[id]).length > 0, `no trace: ${id}`)
  }
  const hash = (text) => createHash('sha256').update(text).digest('hex')
  const scenarios = Object.fromEntries(Object.entries(first).map(([id, surfaces]) => [id, Object.fromEntries(Object.entries(surfaces).map(([surface, text]) => [surface, hash(text)]))]))
  const manifest = { meta: { version: 1, scope: 'partial: child-wait, dispatch-ack, execution-kernel, runner done/cancel' }, scenarios }
  const text = JSON.stringify(manifest, null, 2) + '\n'
  const baseline = path.join(root, 'scripts/baselines/monitor-baseline.json')
  const exportDir = option('--export', undefined)
  if (exportDir) for (const [id, surfaces] of Object.entries(first)) {
    const target = path.join(exportDir, id)
    fs.mkdirSync(target, { recursive: true })
    for (const [surface, content] of Object.entries(surfaces)) fs.writeFileSync(path.join(target, `${surface}.json`), content)
  }
  if (traces && exportDir) for (const [id, content] of Object.entries(traces)) {
    const target = path.join(exportDir, id)
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'monitorTrace.json'), content)
  }
  const traceHashes = traces && Object.fromEntries(Object.entries(traces).map(([id, content]) => [id, hash(content)]))
  const traceBaseline = path.join(root, 'scripts/baselines/monitor-shadow.json')
  const traceText = traces && JSON.stringify(traceHashes, null, 2) + '\n'
  if (args.includes('--update-baseline')) {
    fs.writeFileSync(baseline, text)
    if (traces && !faults) fs.writeFileSync(traceBaseline, traceText)
  } else {
    // 基线按文本比对：core.autocrlf 检出会把 LF 转成 CRLF，读入时统一成 LF，避免换行差异被误判为行为变化
    const readText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    assert.equal(text, readText(baseline), 'baseline mismatch')
    if (traces && !faults) assert.equal(traceText, readText(traceBaseline), 'shadow trace baseline mismatch')
  }
  console.log(`PASS business ${hash(text)}`)
  if (traces) {
    console.log(`PASS shadow trace ${hash(traceText)} ${faults ?? 'no-fault'}; schedules=0`)
    for (const [id, content] of Object.entries(traces)) console.log(`TRACE ${id} ${JSON.parse(content).length}`)
  }
} finally {
  const target = fs.realpathSync(directory)
  if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith('agentdeck-monitor-build-')) throw new Error(`Unsafe temporary directory: ${target}`)
  fs.rmSync(target, { recursive: true, force: true })
}
