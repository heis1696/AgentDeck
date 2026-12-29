// Run from the repository root. The explicit renderer option also permits a
// worktree to read the parent build. Never import the production main entry.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { measureEvents } from './fixtures/hud-overhead/events.cjs'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--renderer-dir' || !args[1])) {
  throw new Error('Usage: node scripts/measure-hud-overhead.mjs [--renderer-dir out/renderer]')
}
const parent = path.resolve('../..')
const worktree = path.basename(path.dirname(process.cwd())) === '.agentdeck-worktrees'
const requested = path.resolve(args[1] ?? 'out/renderer')
const renderer = args.length && worktree && !existsSync(requested) && args[1] === 'out/renderer'
  ? path.join(parent, args[1]) : requested
const binary = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
const electron = [process.cwd(), ...(worktree ? [parent] : [])]
  .map(root => path.join(root, 'node_modules/electron/dist', binary))
  .find(existsSync)
const entry = fileURLToPath(new URL('./fixtures/hud-overhead/main.cjs', import.meta.url))

async function sample(kind, race, sendEvents) {
  const profile = mkdtempSync(path.join(tmpdir(), 'hud-overhead-'))
  try {
    const env = {
      ...process.env, HUD_PROFILE: profile, HUD_ROOT: realpathSync(renderer),
      HUD_KIND: kind, HUD_RACE: String(race), HUD_EVENTS: String(sendEvents)
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    const child = spawn(electron, [entry, '--user-data-dir=' + profile], {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const timeout = setTimeout(() => child.kill(), 30000)
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    }).finally(() => clearTimeout(timeout))
    const line = stdout.split(/\r?\n/).find(item => item.startsWith('HUD_RESULT '))
    if (code !== 0 || !line) throw new Error(`Electron exit ${code}: ${stderr.slice(-1800)}`)
    return JSON.parse(line.slice('HUD_RESULT '.length))
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

const result = {
  schema: 1, platform: process.platform, arch: process.arch, node: process.version,
  renderer, electron, windows: [], errors: [],
  limitations: [
    'One fresh hidden Electron process per case. DOM times use navigation-relative performance.now(), excluding process startup and paint.',
    'Asset bytes are unique completed local JS/CSS file sizes. Memory is app.getAppMetrics for the renderer after two animation frames.',
    'Race cases deliberately delay initial replies until the pushed state appears. Bridge data and event workload are synthetic.',
    'Event bytes count JSON payloads only, not Chromium serialization. Production merges compatible stream deltas before per-event dispatch.',
    'No production workload, React commit timing or savings estimate. Compare builds using --renderer-dir.'
  ]
}
if (!electron || !existsSync(path.join(renderer, 'index.html'))) {
  result.errors.push('Missing local Electron binary or renderer index.html')
} else {
  for (const kind of ['edge-bar', 'quota-widget']) {
    for (const race of [false, true]) {
      try {
        const observation = await sample(kind, race, !race && !result.events)
        if (observation.events) {
          result.events = observation.events
          delete observation.events
        }
        result.windows.push(observation)
      } catch (error) {
        result.errors.push(`${kind} race=${race}: ${error.message}`)
      }
    }
  }
}
if (!result.events) {
  result.events = await measureEvents('node-structuredClone', (channel, frames) => frames.map(frame => structuredClone(frame)))
}
console.log(JSON.stringify(result))
if (result.errors.length || result.windows.some(item => item.race && !item.retainedPush)) process.exitCode = 1
