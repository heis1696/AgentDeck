/**
 * --scale real 套件入口：建数据 → 启动隔离应用 → 跑场景 → 写 JSON、打印对照表。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from './perf-runtime-app.mjs'
import { profileScenarios } from './perf-runtime-profile.mjs'
import { formatComparison, formatTable } from './perf-runtime-report.mjs'
import { animation, layout, restore, switching, typing } from './perf-runtime-scenarios.mjs'
import { seedRealDataset } from './perf-runtime-seed.mjs'

const SCENARIOS = { typing, switch: switching, animation, restore, layout }

function parseArgs(args) {
  const options = { only: Object.keys(SCENARIOS), out: null, compare: null, profile: false, migrated: false, rounds: 5, chars: 100, logMB: 50, samples: 3, skins: ['deck'] }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--profile') { options.profile = true; continue }
    if (flag === '--migrated') { options.migrated = true; continue }
    const value = args[++i]
    if (value === undefined) throw new Error(`${flag} 缺少取值`)
    if (flag === '--scale') continue
    else if (flag === '--only') options.only = value.split(',')
    else if (flag === '--out') options.out = path.resolve(value)
    else if (flag === '--compare') options.compare = path.resolve(value)
    else if (flag === '--rounds') options.rounds = Number(value)
    else if (flag === '--chars') options.chars = Number(value)
    else if (flag === '--log-mb') options.logMB = Number(value)
    else if (flag === '--samples') options.samples = Number(value)
    else if (flag === '--skins') options.skins = value.split(',')
    else throw new Error(`未知参数 ${flag}`)
  }
  const unknown = options.only.filter((name) => !(name in SCENARIOS))
  if (unknown.length) throw new Error(`--only 只接受 ${Object.keys(SCENARIOS).join('|')}，收到 ${unknown.join(',')}`)
  if (!(options.rounds >= 1) || !(options.chars >= 60) || !(options.logMB >= 20)) throw new Error('--rounds ≥1、--chars ≥60、--log-mb ≥20')
  return options
}

export async function runSuite(args, { root, electronPath }) {
  let options
  let baseline = null
  try {
    options = parseArgs(args)
    if (options.compare) baseline = JSON.parse(fs.readFileSync(options.compare, 'utf8'))
  } catch (error) {
    console.error(`❌ ${error.message}`)
    return 1
  }
  const out = options.out ?? path.join(root, 'out', 'perf', `real-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim() } catch { return null } }
  const report = {
    meta: {
      scale: 'real', timestamp: new Date().toISOString(), head: git('rev-parse', '--short', 'HEAD'),
      srcDirty: !!git('status', '--porcelain', '--', 'src'), platform: process.platform,
      cpu: `${os.cpus()[0]?.model} x${os.cpus().length}`, loadNote: '同机其他任务会影响数值', options: { ...options, out: undefined, compare: undefined }
    },
    failures: []
  }

  console.log('造数并启动隔离的 Electron…')
  const launch = () => launchApp({ root, electronPath, seed: (dirs) => seedRealDataset({ ...dirs, logMB: options.logMB, migrated: options.migrated }) })
  let app
  try {
    app = await launch()
  } catch (error) {
    // 偶发启动失败重试一次；原因打印并写进 JSON，不静默吞掉。
    report.meta.launchRetry = String(error.message)
    console.warn(`⚠ 首次启动失败，重试一次：${error.stack ?? error.message}`)
    try {
      app = await launch()
    } catch (again) {
      console.error(`❌ 启动失败：${again.stack ?? again.message}`)
      return 1
    }
  }
  const abort = () => { void app.close().finally(() => process.exit(130)) }
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  const watchdog = setTimeout(() => { console.error('❌ 超过 25 分钟，终止'); abort() }, 25 * 60_000)

  try {
    report.meta.dataset = app.seed
    report.meta.startupMs = app.startupMs
    report.meta.tasksEventsHooked = app.mainInfo.hookedEvents
    const { bounds, displayHz, scaleFactor } = await app.main.evaluate('globalThis.__pp.window()', false)
    report.meta.window = { ...bounds, displayHz, scaleFactor }
    report.meta.electron = await app.main.evaluate('process.versions.electron', false)
    console.log(`数据：${JSON.stringify(app.seed)}`)
    const params = { typing: { chars: options.chars }, switch: { rounds: options.rounds }, animation: { samples: options.samples, skins: options.skins } }
    for (const name of options.only) {
      const started = Date.now()
      process.stdout.write(`场景 ${name} … `)
      try {
        report[name] = await SCENARIOS[name](app, params[name])
        console.log(`${((Date.now() - started) / 1000).toFixed(0)}s`)
      } catch (error) {
        console.log('失败')
        report.failures.push(`${name}: ${error.stack ?? error.message}`)
        await app.main.evaluate('globalThis.__pp.stopStream()', false).catch(() => {})
      }
    }
    if (options.profile) {
      process.stdout.write('CPU profile … ')
      try {
        report.profile = await profileScenarios(app, root)
        console.log('完成')
      } catch (error) {
        console.log('失败')
        report.failures.push(`profile: ${error.stack ?? error.message}`)
      }
    }
  } finally {
    clearTimeout(watchdog)
    report.pageErrors = app.pageErrors.slice(0, 20)
    await app.close()
    process.removeListener('SIGINT', abort)
    process.removeListener('SIGTERM', abort)
  }

  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(report, null, 2))
  console.log(`\n${formatTable(report)}`)
  if (baseline) console.log(`\n${formatComparison(baseline, report)}`)
  if (report.pageErrors.length) console.log(`\n⚠ 渲染层 console 错误 ${report.pageErrors.length} 条（见 JSON pageErrors）`)
  console.log(`\nJSON：${out}`)
  if (report.failures.length) console.error(`\n❌ 失败场景：\n${report.failures.join('\n')}`)
  return report.failures.length ? 1 : 0
}
