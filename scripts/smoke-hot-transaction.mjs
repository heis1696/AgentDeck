#!/usr/bin/env node
/**
 * Transaction smoke for the L1/L2 updater boundary.
 *
 * The feed is local and signed with a temporary key. The Electron check at the
 * end uses the repository's installed electron.exe and creates no BrowserWindow.
 */
import { build } from 'esbuild'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const root = path.resolve(import.meta.dirname, '..')
const shell = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-hot-transaction-'))
const feedDir = path.join(work, 'feed')
const userRoot = path.join(work, 'user-data')
fs.mkdirSync(feedDir, { recursive: true })
fs.mkdirSync(userRoot, { recursive: true })

let server
let failed = 0
let rendererDelayMs = 0
let onArtifact
const artifactRequests = new Map()
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const keyId = `agentdeck-hot-transaction-${Date.now().toString(36)}`
process.env.AGENTDECK_HOT_TRUST_HEX = `${keyId}:${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`
delete process.env.AGENTDECK_DISABLE_HOT

const ok = (condition, message) => {
  console.log(`  ${condition ? '[ok]' : '[FAIL]'} ${message}`)
  if (!condition) failed++
}
const equal = (actual, expected, message) => ok(actual === expected, actual === expected ? message : `${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const version = (n) => `${shell}-hot.${n}`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 10_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message)
    await sleep(10)
  }
}

async function loadTs(entry) {
  const outfile = path.join(work, `${path.basename(entry, '.ts')}-${Math.random().toString(36).slice(2)}.cjs`)
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const { HotUpdater } = await loadTs('src/main/hot/updater.ts')
const { resolveHotState } = await loadTs('src/main/hot/resolve.ts')
const { readPointer } = await loadTs('src/main/hot/pointer.ts')
const { createZipStore } = await loadTs('src/main/hot/zip.ts')
const { canonicalJson } = await loadTs('src/main/hot/canonical.ts')
const { TaskRunner } = await loadTs('src/main/runner.ts')
const { TaskStore } = await loadTs('src/main/store.ts')

function writeTree(channel, release, payload) {
  const tree = path.join(work, 'trees', channel, release)
  fs.rmSync(tree, { recursive: true, force: true })
  for (const [relative, data] of Object.entries(payload)) {
    const target = path.join(tree, ...relative.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
  }
  return tree
}

function treeEntries(tree) {
  const entries = []
  const walk = (dir, base = dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(absolute, base)
      else entries.push({ path: path.relative(base, absolute).split(path.sep).join('/'), data: fs.readFileSync(absolute) })
    }
  }
  walk(tree)
  return entries
}

function publish(channel, release, options = {}) {
  const files = channel === 'payload'
    ? {
        'out/main/index.js': Buffer.from(`module.exports = { version: ${JSON.stringify(release)} }\n`),
        'out/renderer/index.html': Buffer.from(`<!doctype html><body>payload ${release}</body>\n`)
      }
    : {
        'out/renderer/index.html': Buffer.from(`<!doctype html><body>renderer ${release}</body>\n`),
        'out/renderer/app.js': Buffer.from(`console.log(${JSON.stringify(release)})\n`)
      }
  const tree = writeTree(channel, release, files)
  const entries = treeEntries(tree)
  const zip = Buffer.from(createZipStore(entries))
  const manifestFiles = entries.map((entry) => ({ path: entry.path, sha256: sha256(entry.data), size: entry.data.length }))
  const payload = {
    schemaVersion: 1,
    channel,
    version: release,
    minMainVersion: options.minMainVersion ?? shell,
    minShellVersion: options.minShellVersion ?? shell,
    releaseDate: new Date().toISOString(),
    keyId,
    artifact: { name: `${channel}-${release}.zip`, sha256: sha256(zip), size: zip.length },
    files: manifestFiles
  }
  const manifest = JSON.stringify({
    payload,
    signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64')
  })
  const channelDir = path.join(feedDir, channel)
  fs.rmSync(channelDir, { recursive: true, force: true })
  fs.mkdirSync(channelDir, { recursive: true })
  fs.writeFileSync(path.join(channelDir, 'manifest.json'), manifest)
  fs.writeFileSync(path.join(channelDir, payload.artifact.name), zip)
}

function publishShell(release, options = {}) {
  const exeName = path.basename(process.execPath)
  const tree = writeTree('shell', release, {
    [exeName]: Buffer.from(`mock-exe ${release}\n`),
    'resources/app.asar': Buffer.from(`mock-asar ${release}\n`)
  })
  const entries = treeEntries(tree)
  const zip = Buffer.from(createZipStore(entries))
  const manifestFiles = entries.map((entry) => ({ path: entry.path, sha256: sha256(entry.data), size: entry.data.length }))
  const payload = {
    schemaVersion: 1,
    channel: 'shell',
    version: release,
    minMainVersion: options.minMainVersion ?? '0.18.2',
    minShellVersion: options.minShellVersion ?? '0.18.2',
    releaseDate: new Date().toISOString(),
    keyId,
    artifact: { name: `shell-${release}.zip`, sha256: sha256(zip), size: zip.length },
    files: manifestFiles
  }
  const manifest = JSON.stringify({
    payload,
    signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64')
  })
  const channelDir = path.join(feedDir, 'shell')
  fs.rmSync(channelDir, { recursive: true, force: true })
  fs.mkdirSync(channelDir, { recursive: true })
  fs.writeFileSync(path.join(channelDir, 'manifest.json'), manifest)
  fs.writeFileSync(path.join(channelDir, payload.artifact.name), zip)
}

function setUserData(name) {
  const userData = path.join(userRoot, name)
  fs.rmSync(userData, { recursive: true, force: true })
  fs.mkdirSync(userData, { recursive: true })
  return userData
}

function countArtifacts(channel) {
  return artifactRequests.get(channel) ?? 0
}

function makeUpdater(userData, idle = true, opts = {}) {
  let currentIdle = idle
  const calls = { relaunch: [], quit: [], swaps: [], loadFile: [] }
  const states = []
  const updater = new HotUpdater({
    getWindow: () => ({ loadFile: (file) => calls.loadFile.push(file), webContents: { send: () => {} } }),
    isMainIdle: () => typeof currentIdle === 'function' ? currentIdle() : currentIdle,
    relaunchForUpdate: (release) => calls.relaunch.push(release),
    quitForShellUpdate: () => calls.quit.push('quit'),
    performShellSwap: opts.performShellSwap ?? ((params) => calls.swaps.push(params)),
    settings: () => ({ updateFeedUrl: opts.feedBase ?? feedBase }),
    getUserDataDir: () => userData,
    getShellVersion: () => opts.shellVersion ?? shell,
    getAppDir: () => opts.appDir ?? null
  })
  updater.onState((snapshot) => states.push(snapshot))
  return { updater, calls, states, setIdle: (value) => { currentIdle = value } }
}

function pointerVersion(userData, channel) {
  try { return readPointer(userData, channel)?.version ?? null } catch { return '<invalid>' }
}

function effective(userData) {
  const resolved = resolveHotState(userData, shell)
  return {
    payload: resolved.payload?.version ?? null,
    renderer: resolved.rendererVersion ?? null,
    html: resolved.rendererIndexHtml ? path.relative(userData, resolved.rendererIndexHtml).split(path.sep).join('/') : null
  }
}

server = http.createServer((request, response) => {
  const relative = decodeURIComponent((request.url ?? '/').split('?')[0]).replace(/^\/+/, '')
  const file = path.resolve(feedDir, relative)
  const inside = file === feedDir || file.startsWith(`${feedDir}${path.sep}`)
  if (!inside || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404)
    response.end('not found')
    return
  }
  if (!relative.endsWith('/manifest.json')) {
    const channel = relative.split('/')[0]
    artifactRequests.set(channel, countArtifacts(channel) + 1)
    onArtifact?.(channel)
  }
  const bytes = fs.readFileSync(file)
  response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length })
  if (relative.startsWith('renderer/') && relative.endsWith('.zip') && rendererDelayMs) {
    setTimeout(() => response.end(bytes), rendererDelayMs)
  } else {
    response.end(bytes)
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const feedBase = `http://127.0.0.1:${server.address().port}`

async function scenarioSameRoundUnlocksL2() {
  console.log('\n[scenario] same round L1 unlocks L2 and restarts once')
  const userData = setUserData('same-round')
  const l1 = version(2)
  const l2 = version(3)
  publish('payload', l1)
  publish('renderer', l2, { minMainVersion: l1 })
  const context = makeUpdater(userData)
  const beforeL2Artifacts = countArtifacts('renderer')
  const checked = await context.updater.check()
  equal(checked.available?.payload, l1, 'check exposes L1')
  equal(checked.available?.renderer, undefined, 'old L1 gate rejects dependent L2 during initial check')
  const applied = await context.updater.applyAll()
  equal(applied.ok, true, 'applyAll succeeds after re-fetching L2')
  equal(context.calls.relaunch.length, 1, 'applyAll relaunches exactly once')
  equal(context.calls.relaunch[0], l1, 'relaunch is for the effective L1')
  equal(context.calls.loadFile.length, 0, 'batch L2 is not loaded into the old main process')
  equal(pointerVersion(userData, 'payload'), l1, 'L1 pointer is committed')
  equal(pointerVersion(userData, 'renderer'), l2, 'L2 pointer is committed')
  ok(countArtifacts('renderer') > beforeL2Artifacts, 'L2 download is performed after L1 becomes effective')
  const resolved = effective(userData)
  equal(resolved.payload, l1, 'new process resolves the L1 payload')
  equal(resolved.renderer, l2, 'new process resolves the dependent L2')
}

async function scenarioDelayedL2() {
  console.log('\n[scenario] busy L1 stages and delays L2 download')
  const userData = setUserData('staged')
  const l1 = version(4)
  const l2 = version(5)
  publish('payload', l1)
  publish('renderer', l2, { minMainVersion: l1 })
  const context = makeUpdater(userData, false)
  const rendererArtifacts = countArtifacts('renderer')
  await context.updater.check()
  const applied = await context.updater.applyAll()
  equal(applied.ok, true, 'busy applyAll leaves a staged L1')
  equal(context.updater.hasStagedPayload(), true, 'L1 keeps staged semantics while busy')
  equal(pointerVersion(userData, 'payload'), null, 'busy L1 does not flip its pointer')
  equal(pointerVersion(userData, 'renderer'), null, 'dependent L2 pointer stays untouched')
  equal(countArtifacts('renderer'), rendererArtifacts, 'dependent L2 is not downloaded early')
  equal(context.calls.relaunch.length, 0, 'staging does not relaunch')
  const checkedWhileStaged = await context.updater.check()
  equal(checkedWhileStaged.phase, 'staged', 'check preserves the staged payload phase')
  equal(checkedWhileStaged.channel, 'payload', 'check preserves the staged payload channel')
  equal(checkedWhileStaged.stagedVersion, l1, 'check preserves the staged payload version')
  equal(context.updater.hasStagedPayload(), true, 'check does not clear the staged payload')
  context.setIdle(true)
  await context.updater.applyStagedOnQuit()
  equal(pointerVersion(userData, 'payload'), l1, 'staged L1 flips during quit')
  equal(context.calls.relaunch.length, 1, 'quit completion schedules exactly one relaunch')
  await context.updater.applyStagedOnQuit()
  equal(context.calls.relaunch.length, 1, 'repeated quit completion does not relaunch again')

  const next = makeUpdater(userData)
  const checked = await next.updater.check()
  equal(checked.available?.renderer, l2, 'L2 becomes available after the new L1 is active')
  equal((await next.updater.apply('renderer')).ok, true, 'delayed L2 can be applied in the next process')
  equal(pointerVersion(userData, 'renderer'), l2, 'delayed L2 pointer is committed')
}

async function scenarioBusyCheckPreservesState() {
  console.log('\n[scenario] busy check returns the active update state without overwriting it')
  const userData = setUserData('busy-check')
  const release = version(15)
  publish('renderer', release)
  rendererDelayMs = 250
  const context = makeUpdater(userData)
  const applyPromise = context.updater.apply('renderer')
  for (let i = 0; i < 100 && !context.states.some((state) => state.phase === 'downloading' && state.channel === 'renderer'); i++) {
    await sleep(5)
  }
  const checked = await context.updater.check()
  equal(checked.phase, 'downloading', 'busy check returns the active downloading phase')
  equal(checked.channel, 'renderer', 'busy check returns the active channel')
  equal(context.states.some((state) => state.phase === 'idle' && state.channel === null), false, 'busy check emits no overwriting idle state')
  equal((await applyPromise).ok, true, 'the active update still completes')
  rendererDelayMs = 0
}

async function scenarioFeedRollbackAfterCheck() {
  console.log('\n[scenario] feed rollback after check never downgrades')
  const userData = setUserData('feed-rollback')
  const active = version(6)
  const newer = version(7)
  publish('payload', active)
  const context = makeUpdater(userData)
  equal((await context.updater.apply('payload')).ok, true, 'seed active L1')
  const beforeRelaunches = context.calls.relaunch.length
  publish('payload', newer)
  await context.updater.check()
  publish('payload', active)
  equal((await context.updater.applyAll()).ok, true, 'rollback between check and apply is treated as a no-op')
  equal(pointerVersion(userData, 'payload'), active, 'feed rollback cannot move the L1 pointer backward')
  equal(context.calls.relaunch.length, beforeRelaunches, 'feed rollback does not relaunch')
}

async function scenarioDirectOldVersion() {
  console.log('\n[scenario] direct same/old version applications are guarded')
  const userData = setUserData('direct-old')
  const activeL1 = version(8)
  const activeL2 = version(10)
  const oldL1 = version(7)
  const oldL2 = version(9)
  const context = makeUpdater(userData)
  publish('payload', activeL1)
  equal((await context.updater.apply('payload')).ok, true, 'seed direct L1')
  publish('payload', oldL1)
  equal((await context.updater.apply('payload')).ok, false, 'direct old L1 is rejected')
  equal(pointerVersion(userData, 'payload'), activeL1, 'old L1 cannot move its pointer')

  publish('renderer', activeL1)
  equal((await context.updater.apply('renderer')).ok, true, 'renderer already bundled in L1 is idempotent')
  equal(pointerVersion(userData, 'renderer'), null, 'bundled renderer needs no standalone pointer')

  publish('renderer', activeL2)
  equal((await context.updater.apply('renderer')).ok, true, 'seed direct L2')
  const loads = context.calls.loadFile.length
  publish('renderer', activeL2)
  equal((await context.updater.apply('renderer')).ok, true, 'same L2 is idempotent')
  equal(context.calls.loadFile.length, loads, 'same L2 does not reload the renderer')
  publish('renderer', oldL2)
  equal((await context.updater.apply('renderer')).ok, false, 'direct old L2 is rejected')
  equal(pointerVersion(userData, 'renderer'), activeL2, 'old L2 cannot move its pointer')

  for (const channel of ['payload', 'renderer']) {
    publish(channel, version(12))
    await context.updater.check()
    publish(channel, channel === 'payload' ? oldL1 : oldL2)
    equal((await context.updater.applyAll()).ok, true, `${channel} stale check is reconciled without downgrading`)
    equal(pointerVersion(userData, channel), channel === 'payload' ? activeL1 : activeL2, `${channel} pointer survives feed rollback after check`)
    equal(context.updater.getState().available?.[channel], undefined, `${channel} obsolete feed version no longer appears available`)
  }
}

async function scenarioCompletedSessionCanUpdate() {
  console.log('\n[scenario] completed and followed-up tasks do not block an update')
  const userData = setUserData('completed-session')
  const store = new TaskStore(userData)
  let backendEvents
  let backendTurn
  let sends = 0
  const session = {
    sessionId: 'hot-update-completed-session',
    turnScoped: true,
    // 真实一次性 CLI（agy/claude/codex/opencode）在 session.send() 里同样会回调
    // events.onLaunch：followUp 走 liveSession 后若不按回合清账，isIdle() 会永久 false。
    async send(content, turn) { sends++; backendTurn = turn; backendEvents.onLaunch?.({ stop: async () => {} }) },
    async stop() {},
    async close() {}
  }
  const backend = {
    id: 'fake', label: 'fake',
    async start({ events, turn }) { backendEvents = events; backendTurn = turn; events.onLaunch?.({ stop: async () => {} }); return session }
  }
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false }))
  const context = makeUpdater(userData, () => runner.isIdle())
  const payloadVersion = version(40)
  const rendererVersion = version(41)
  publish('payload', payloadVersion)
  publish('renderer', rendererVersion, { minMainVersion: payloadVersion })
  try {
    equal(runner.isIdle(), true, 'a fresh runner allows updates')
    const task = store.create({ title: 'update regression', prompt: 'complete', workdir: '', backend: backend.id })
    runner.enqueue(task)
    await waitUntil(() => runner.sessionCount() === 1, 'task session did not start')
    equal(runner.isIdle(), false, 'an executing task still blocks payload activation')
    equal((await context.updater.apply('payload')).ok, true, 'running task permits downloading and staging')
    equal(pointerVersion(userData, 'payload'), null, 'running task leaves the payload pointer untouched')
    equal(context.calls.relaunch.length, 0, 'running task is not interrupted by an update')

    backendEvents.onTurnEnd({ ok: true, response: 'completed task' }, backendTurn)
    await waitUntil(() => store.get(task.id)?.status === 'done'
      && runner.launchHandles.size === 0 && runner.eventBatchers.size === 0, 'task did not finish draining')
    equal(runner.sessionCount(), 1, 'completed session remains available for follow-up')
    equal(runner.isIdle(), true, 'a completed cached session must not block updates')

    const followUp = runner.followUp(task.id, 'follow up')
    await waitUntil(() => sends === 1, 'cached session did not accept the follow-up')
    equal(runner.isIdle(), false, 'a follow-up using the cached session blocks updates while running')
    backendEvents.onTurnEnd({ ok: true, response: 'completed follow-up' }, backendTurn)
    equal((await followUp).ok, true, 'cached session follow-up still succeeds')
    equal(runner.sessionCount(), 1, 'follow-up completion retains the reusable session')
    equal(runner.launchHandles.size, 0, 'a finished follow-up releases its launch handle')
    equal(runner.isIdle(), true, 'a finished follow-up restores update eligibility')

    equal((await context.updater.applyAll()).ok, true, 'updating after completed work succeeds without restarting first')
    equal(pointerVersion(userData, 'payload'), payloadVersion, 'completed work allows activating the staged payload')
    equal(pointerVersion(userData, 'renderer'), rendererVersion, 'completed work allows the dependent renderer update')
    equal(context.calls.relaunch.length, 1, 'completed work permits exactly one update relaunch')
  } finally {
    context.updater.stop()
    await runner.shutdown()
    store.flush()
  }
}

async function scenarioElectronRestart() {
  console.log('\n[scenario] real HotUpdater waits for delayed L2 before Electron restarts')
  const electron = createRequire(import.meta.url)('electron')
  ok(fs.existsSync(electron), 'repository Electron binary is available')
  if (!fs.existsSync(electron)) return
  const electronDir = path.join(work, 'electron')
  fs.mkdirSync(electronDir, { recursive: true })
  const logFile = path.join(electronDir, 'lifecycle.log')
  const dataDir = path.join(electronDir, 'user-data')
  fs.mkdirSync(dataDir, { recursive: true })
  const l1 = version(20)
  const l2 = version(21)
  publish('payload', l1)
  publish('renderer', l2, { minMainVersion: l1 })
  rendererDelayMs = 800
  await build({
    entryPoints: [path.join(root, 'src/main/hot/updater.ts'), path.join(root, 'src/main/hot/resolve.ts'),
      path.join(root, 'src/main/runner.ts'), path.join(root, 'src/main/store.ts')],
    outdir: electronDir, entryNames: '[name]', outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node',
    format: 'cjs', target: 'node18', logLevel: 'silent'
  })
  const harness = path.join(electronDir, 'main.cjs')
  fs.writeFileSync(harness, `
const { app } = require('electron')
const fs = require('node:fs')
const { HotUpdater } = require('./updater.cjs')
const { resolveHotState } = require('./resolve.cjs')
const { TaskRunner } = require('./runner.cjs')
const { TaskStore } = require('./store.cjs')
const dataDir = process.env.AGENTDECK_TRANSACTION_USER_DATA
const shell = process.env.AGENTDECK_TRANSACTION_SHELL
const restarted = process.argv.includes('--hot-transaction-restarted')
let runner
let store
let quitReady = false
let quitInProgress = false
let stoppedSessions = 0
let closedSessions = 0
const log = (event, fields = {}) => fs.appendFileSync(process.env.AGENTDECK_TRANSACTION_LOG,
  JSON.stringify({ event, pid: process.pid, restarted, ...fields }) + '\\n')
app.disableHardwareAcceleration()
app.setPath('userData', dataDir)
const timeout = setTimeout(() => { log('timeout'); app.exit(1) }, 15000)
app.on('will-quit', () => { clearTimeout(timeout); log('quit') })
app.on('before-quit', (event) => {
  if (quitReady) return
  event.preventDefault()
  if (quitInProgress) return
  quitInProgress = true
  void (async () => {
    await runner?.shutdown()
    store?.flush()
    log('runner-stopped', { sessions: runner?.sessionCount(), stoppedSessions, closedSessions })
  })().finally(() => { quitReady = true; app.quit() })
})
app.whenReady().then(async () => {
  log('boot')
  store = new TaskStore(dataDir)
  const backend = {
    id: 'fake', label: 'fake',
    async start({ events, turn }) {
      setTimeout(() => events.onTurnEnd({ ok: true, response: 'finished before update' }, turn), 10)
      return {
        sessionId: 'electron-update-completed-session', turnScoped: true,
        async send() {},
        async stop() { stoppedSessions++ },
        async close() { closedSessions++ }
      }
    }
  }
  runner = new TaskRunner(store, new Map([[backend.id, backend]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false }))
  if (!restarted) {
    const task = store.create({ title: 'finished before update', prompt: 'finish', workdir: '', backend: backend.id })
    runner.enqueue(task)
    while (store.get(task.id)?.status !== 'done' || runner.launchHandles.size || runner.eventBatchers.size) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    log('completed-task', { status: store.get(task.id)?.status, sessions: runner.sessionCount(), idle: runner.isIdle() })
  }
  const updater = new HotUpdater({
    getWindow: () => ({ loadFile: () => log('load-renderer'), webContents: { send: () => {} } }),
    isMainIdle: () => runner.isIdle(),
    relaunchForUpdate: (version) => {
      const hot = resolveHotState(dataDir, shell)
      log('relaunch-requested', { version, payload: hot.payload?.version, renderer: hot.rendererVersion })
      app.relaunch({ args: ['--no-sandbox', '--disable-gpu', __filename, '--hot-transaction-restarted'] })
      app.quit()
    },
    settings: () => ({ updateFeedUrl: process.env.AGENTDECK_TRANSACTION_FEED }),
    getUserDataDir: () => dataDir,
    getShellVersion: () => shell,
    getAppDir: () => null
  })
  const state = await updater.check()
  log('checked', { state, taskStatus: store.list().find((task) => task.title === 'finished before update')?.status })
  if (restarted) { app.quit(); return }
  const result = await updater.applyAll()
  log('applied', { result })
  if (!result.ok) app.exit(1)
}).catch((error) => { log('error', { message: String(error.stack || error) }); app.exit(1) })
`)
  const env = { ...process.env, AGENTDECK_TRANSACTION_USER_DATA: dataDir, AGENTDECK_TRANSACTION_LOG: logFile,
    AGENTDECK_TRANSACTION_SHELL: shell, AGENTDECK_TRANSACTION_FEED: feedBase }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AGENTDECK_HOT_AUTO_APPLY_SHELL
  const child = spawn(electron, ['--no-sandbox', '--disable-gpu', harness], {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
    env
  })
  const guard = setTimeout(() => child.kill(), 20_000)
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    equal(code, 0, 'initial Electron process exits normally after the update')
  } finally {
    clearTimeout(guard)
  }
  const readEvents = () => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : []
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && !readEvents().some((event) => event.restarted && event.event === 'quit')) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const events = readEvents()
  const boots = events.filter((event) => event.event === 'boot')
  const launches = events.filter((event) => event.event === 'relaunch-requested')
  const completed = events.find((event) => event.event === 'completed-task')
  const shutdown = events.find((event) => !event.restarted && event.event === 'runner-stopped')
  const after = events.find((event) => event.restarted && event.event === 'checked')?.state
  equal(launches.length, 1, 'real updater requests exactly one relaunch')
  equal(completed?.status, 'done', 'real task finishes before applying the update')
  equal(completed?.sessions, 1, 'real completed task retains its cached session before updating')
  equal(completed?.idle, true, 'real update gate allows a completed cached session')
  equal(shutdown?.sessions, 0, 'update shutdown releases cached runner sessions')
  equal(shutdown?.stoppedSessions, 1, 'update shutdown stops the cached backend session once')
  equal(shutdown?.closedSessions, 1, 'update shutdown closes the cached backend session once')
  equal(launches[0]?.payload, l1, 'L1 is committed before requesting relaunch')
  equal(launches[0]?.renderer, l2, 'delayed L2 is committed before requesting relaunch')
  equal(events.some((event) => event.event === 'load-renderer'), false, 'old main never loads the dependent L2')
  equal(boots.length, 2, 'Electron produces exactly two headless boots')
  ok(boots[0]?.pid !== boots[1]?.pid, 'relaunch uses a new process')
  equal(after?.currentVersion, l1, 'restarted updater resolves the new L1')
  equal(events.find((event) => event.restarted && event.event === 'checked')?.taskStatus, 'done',
    'completed task history remains durable after the update relaunch')
  equal(after?.activeRendererVersion, l2, 'restarted updater resolves the new L2')
  equal(after && Object.keys(after.available ?? {}).length, 0, 'restarted updater does not repeat the update prompt')
  equal(events.filter((event) => event.event === 'quit').length, 2, 'both isolated Electron processes finish')
  equal(events.some((event) => event.event === 'error' || event.event === 'timeout'), false, 'real lifecycle has no error or timeout')
  rendererDelayMs = 0
}

async function scenarioPointerChangesDuringDownload() {
  console.log('\n[scenario] pointer advances while an older artifact is downloading')
  for (const channel of ['payload', 'renderer']) {
    const userData = setUserData(`download-${channel}`)
    const newerData = setUserData(`advanced-${channel}`)
    const context = makeUpdater(userData)
    publish(channel, version(27))
    equal((await context.updater.apply(channel)).ok, true, `${channel} seeds the current version`)
    publish(channel, version(30))
    equal((await makeUpdater(newerData).updater.apply(channel)).ok, true, `${channel} prepares a verified newer installation`)
    publish(channel, version(29))
    const directory = channel === 'payload' ? 'hot-app' : 'hot-renderer'
    onArtifact = (requestedChannel) => {
      if (requestedChannel !== channel) return
      onArtifact = undefined
      fs.cpSync(path.join(newerData, directory), path.join(userData, directory), { recursive: true })
    }
    equal((await context.updater.apply(channel)).ok, false, `${channel} rechecks the version before flipping its pointer`)
    equal(pointerVersion(userData, channel), version(30), `${channel} preserves the newer pointer installed during download`)
    onArtifact = undefined
  }
}

const bumpMinor = (v) => {
  const [maj, min] = v.split('.').map(Number)
  return `${maj}.${min + 1}.0`
}
const nextBase = bumpMinor(shell)

function makeMockAppDir(name) {
  const appDir = path.join(work, 'apps', name, 'AgentDeck')
  fs.rmSync(path.dirname(appDir), { recursive: true, force: true })
  fs.mkdirSync(appDir, { recursive: true })
  fs.writeFileSync(path.join(appDir, path.basename(process.execPath)), 'old-exe\n')
  return appDir
}

async function scenarioShellBaseOneClick() {
  console.log('\n[scenario] base shell release updates in one click and one restart without phantom -hot')
  const userData = setUserData('shell-base-one-click')
  const appDir = makeMockAppDir('base-one-click')
  publish('payload', version(10))
  const seed = makeUpdater(userData, true, { appDir })
  equal((await seed.updater.apply('payload')).ok, true, 'seed old hotfix payload')

  publishShell(nextBase)
  publish('payload', nextBase, { minMainVersion: '0.18.2', minShellVersion: '0.18.2' })
  publish('renderer', nextBase, { minMainVersion: nextBase, minShellVersion: '0.18.2' })

  const beforePayload = countArtifacts('payload')
  const beforeRenderer = countArtifacts('renderer')
  const context = makeUpdater(userData, true, { appDir })
  const checked = await context.updater.check()
  equal(checked.available?.shell, nextBase, 'check surfaces shell base update')
  const applied = await context.updater.applyAll()
  equal(applied.ok, true, `one-click shell applyAll succeeds: ${applied.error}`)
  equal(context.calls.swaps.length, 1, 'shell swap helper runs immediately in one click when idle')
  equal(context.calls.quit.length, 1, 'shell update quits once for swap helper')
  equal(context.calls.relaunch.length, 0, 'no separate L1 relaunch precedes shell swap')
  equal(countArtifacts('payload'), beforePayload, 'base shell does not redundantly download equal payload')
  equal(countArtifacts('renderer'), beforeRenderer, 'base shell does not redundantly download equal renderer')
  equal(pointerVersion(userData, 'payload'), null, 'stale old-hot payload pointer is cleared')

  const after = makeUpdater(userData, true, { appDir, shellVersion: nextBase })
  after.updater.notifyApplied(nextBase)
  const postCheck = await after.updater.check()
  equal(Object.keys(postCheck.available ?? {}).length, 0, 'no phantom update remains after base shell restart')
  equal(postCheck.justAppliedVersion, nextBase, 'post-update snapshot tracks applied version')
  equal(postCheck.postUpdateStatus, 'complete', 'post-update verification reports complete')
}

async function scenarioShellPlusHotfixOneClick() {
  console.log('\n[scenario] shell + newer hotfix bundle updates in one click and one restart')
  const userData = setUserData('shell-plus-hotfix')
  const appDir = makeMockAppDir('plus-hotfix')
  publish('payload', version(10))
  equal((await makeUpdater(userData, true, { appDir }).updater.apply('payload')).ok, true, 'seed old hotfix payload')

  const hotL1 = `${nextBase}-hot.3`
  const hotL2 = `${nextBase}-hot.4`
  publishShell(nextBase)
  publish('payload', hotL1, { minMainVersion: '0.18.2', minShellVersion: nextBase })
  publish('renderer', hotL2, { minMainVersion: hotL1, minShellVersion: nextBase })

  const context = makeUpdater(userData, true, { appDir })
  await context.updater.check()
  const applied = await context.updater.applyAll()
  equal(applied.ok, true, `shell+hotfix applyAll succeeds: ${applied.error}`)
  equal(context.calls.swaps.length, 1, 'shell swap runs once')
  equal(context.calls.swaps[0]?.version, hotL2, 'swap helper receives final target version')
  equal(context.calls.quit.length, 1, 'quits once for swap helper')
  equal(context.calls.relaunch.length, 0, 'does not double-restart via L1 relaunch')
  equal(pointerVersion(userData, 'payload'), hotL1, 'L1 hotfix pointer is staged & committed with shell')
  equal(pointerVersion(userData, 'renderer'), hotL2, 'L2 hotfix pointer is staged & committed with shell')

  const resolved = resolveHotState(userData, nextBase)
  equal(resolved.payload?.version, hotL1, 'new shell boots directly into bundled L1 hotfix')
  equal(resolved.rendererVersion, hotL2, 'new shell boots directly into bundled L2 hotfix')

  const after = makeUpdater(userData, true, { appDir, shellVersion: nextBase })
  after.updater.notifyApplied(hotL2)
  const postCheck = await after.updater.check()
  equal(Object.keys(postCheck.available ?? {}).length, 0, 'all channels settled after single restart')
  equal(postCheck.postUpdateStatus, 'complete', 'post-update verification reports complete')
}

async function scenarioShellPreservesNewerHotfix() {
  console.log('\n[scenario] catching up shell preserves an already-installed newer hotfix')
  const userData = setUserData('shell-preserve-newer')
  const appDir = makeMockAppDir('preserve-newer')
  const newerHot = `${nextBase}-hot.10`
  publish('payload', newerHot, { minMainVersion: '0.18.2', minShellVersion: shell })
  equal((await makeUpdater(userData, true, { appDir }).updater.apply('payload')).ok, true, 'seed newer hotfix')

  publishShell(nextBase)
  publish('payload', newerHot, { minMainVersion: '0.18.2', minShellVersion: shell })
  publish('renderer', newerHot, { minMainVersion: newerHot, minShellVersion: shell })

  const beforePayload = countArtifacts('payload')
  const context = makeUpdater(userData, true, { appDir })
  await context.updater.check()
  const applied = await context.updater.applyAll()
  equal(applied.ok, true, `shell catch-up succeeds: ${applied.error}`)
  equal(countArtifacts('payload'), beforePayload, 'existing newer payload is not re-downloaded')
  equal(context.calls.swaps.length, 1, 'shell swap runs once')
  equal(pointerVersion(userData, 'payload'), newerHot, 'existing newer L1 pointer is preserved instead of downgraded')
  const resolved = resolveHotState(userData, nextBase)
  equal(resolved.payload?.version, newerHot, 'new shell keeps using newer L1')
}

async function scenarioShellBusyStagesAndCommits() {
  console.log('\n[scenario] busy shell applyAll stages safely without flipping pointers until idle confirmation')
  const userData = setUserData('shell-busy-stage')
  const appDir = makeMockAppDir('busy-stage')
  const hotL1 = `${nextBase}-hot.3`
  publishShell(nextBase)
  publish('payload', hotL1, { minMainVersion: '0.18.2', minShellVersion: nextBase })
  publish('renderer', hotL1, { minMainVersion: hotL1, minShellVersion: nextBase })

  const context = makeUpdater(userData, false, { appDir })
  await context.updater.check()
  const staged = await context.updater.applyAll()
  equal(staged.ok, true, 'busy applyAll stages shell without failing')
  equal(context.calls.swaps.length, 0, 'busy applyAll does not swap shell')
  equal(context.calls.quit.length, 0, 'busy applyAll does not quit')
  equal(pointerVersion(userData, 'payload'), null, 'busy applyAll does not flip L1 pointer prematurely')
  const snap = context.updater.getState()
  equal(snap.phase, 'staged', 'state is staged')
  equal(snap.channel, 'shell', 'staged channel is shell')
  equal(snap.stagedVersion, hotL1, 'stagedVersion reflects final bundled target')
  const checkedBusy = await context.updater.check()
  equal(checkedBusy.phase, 'staged', 'check preserves staged shell phase')
  equal(checkedBusy.stagedVersion, hotL1, 'check preserves final stagedVersion')

  context.setIdle(true)
  const committed = await context.updater.apply('shell')
  equal(committed.ok, true, 'idle confirmation commits staged shell and bundled L1')
  equal(context.calls.swaps.length, 1, 'swap runs once on idle confirmation')
  equal(context.calls.quit.length, 1, 'quit runs once on idle confirmation')
  equal(pointerVersion(userData, 'payload'), hotL1, 'L1 pointer flips on idle confirmation')
}

async function scenarioRejectsStalePayloadOnNewerShell() {
  console.log('\n[scenario] resolveHotState rejects payload <= shellVersion and offline check marks unverified')
  const userData = setUserData('stale-payload-on-newer-shell')
  publish('payload', version(10))
  equal((await makeUpdater(userData).updater.apply('payload')).ok, true, 'seed old payload')
  const resolvedOld = resolveHotState(userData, nextBase)
  equal(resolvedOld.payload, null, 'newer shell ignores older L1 pointer')
  equal(resolvedOld.reason, 'payload-rejected:payload-version-not-newer', 'diagnoses payload-version-not-newer')

  const offline = makeUpdater(userData, true, { feedBase: 'http://127.0.0.1:1', shellVersion: nextBase })
  offline.updater.notifyApplied(nextBase)
  const offlineChecked = await offline.updater.check()
  equal(offlineChecked.justAppliedVersion, nextBase, 'offline post-check keeps justAppliedVersion')
  equal(offlineChecked.postUpdateStatus, 'unverified', 'offline post-check marks unverified instead of complete')
}

try {
  await scenarioSameRoundUnlocksL2()
  await scenarioDelayedL2()
  await scenarioBusyCheckPreservesState()
  await scenarioFeedRollbackAfterCheck()
  await scenarioDirectOldVersion()
  await scenarioPointerChangesDuringDownload()
  await scenarioCompletedSessionCanUpdate()
  await scenarioShellBaseOneClick()
  await scenarioShellPlusHotfixOneClick()
  await scenarioShellPreservesNewerHotfix()
  await scenarioShellBusyStagesAndCommits()
  await scenarioRejectsStalePayloadOnNewerShell()
  await scenarioElectronRestart()
} finally {
  await new Promise((resolve) => server?.close(resolve))
  try { fs.rmSync(work, { recursive: true, force: true }) } catch { /* keep diagnostics if Windows still holds a file */ }
}

if (failed) {
  console.error(`\n[FAIL] SMOKE HOT TRANSACTION: ${failed} assertion(s) failed`)
  process.exitCode = 1
} else {
  console.log('\n[ok] SMOKE HOT TRANSACTION: all transaction and isolated Electron checks passed')
}
