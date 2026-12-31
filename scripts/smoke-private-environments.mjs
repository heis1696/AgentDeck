// 指纹环境：入参与列表文件、启动参数、数据保留与清除、清扫不误删，以及（可选）真实内核。
// 真实内核用例：AGENTDECK_FINGERPRINT_KERNEL=<解压后的内核目录> node scripts/smoke-private-environments.mjs
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
if (process.platform !== 'win32') { console.log('SKIP 仅 Windows'); process.exit(0) }
const outfile = path.join(root, 'out', 'smoke-private-environments.mjs')
await build({
  stdin: {
    contents: ['launch', 'input', 'environments', 'sessions', 'service', 'managed-engine'].map((name) => `export * from './src/main/browser/external/${name}'`).join('\n') + "\nexport { registerPrivateBrowserIpc } from './src/main/ipc/private-browser'",
    resolveDir: root, loader: 'ts'
  },
  outfile, bundle: true, platform: 'node', format: 'esm', target: 'node18', external: ['electron'],
  // net-fetch 会取 electron 的会话；这里不下载，给空实现即可
  plugins: [{ name: 'electron', setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const net = {}, session = {}, app = {}, ipcMain = { handle: (name, run) => { (globalThis.ipcHandlers ??= {})[name] = run } }' }))
  } }]
})
const m = await import(pathToFileURL(outfile).href)
const ok = (message) => console.log(`  OK ${message}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (test, message, ms = 20_000) => {
  const end = Date.now() + ms
  while (!await test()) { if (Date.now() > end) throw new Error(`等待超时：${message}`); await sleep(50) }
}
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck env-')))
const cleanups = []
const input = (patch = {}) => ({ name: '环境', brand: 'chrome', timezone: null, language: null, proxy: { mode: 'system' }, keepData: true, ...patch })

function testInput() {
  console.log('入参')
  const parsed = m.parseFingerprintEnvironmentInput({ ...input({ name: '  甲  ', timezone: 'America/New_York', language: 'en-US' }), seed: 1, id: 'x' })
  assert.deepEqual(parsed, input({ name: '甲', timezone: 'America/New_York', language: 'en-US' }))
  for (const bad of [null, {}, { name: ' ' }, { name: 'a\nb' }, { name: 'x'.repeat(41) }, { brand: 'opera' }, { timezone: 'Mars/X' }, { timezone: '+08:00' },
    { timezone: 'UTC --no-sandbox' }, { timezone: undefined }, { language: 'xx-YY' }, { language: 'en-US --x' }, { keepData: 'yes' },
    { proxy: { mode: 'custom', server: 'http://u:p@h:1' } }]) {
    assert.throws(() => m.parseFingerprintEnvironmentInput(bad && Object.keys(bad).length ? { ...input(), ...bad } : bad), /./, JSON.stringify(bad))
  }
  assert.throws(() => m.parseManagedEngineId('edge'))
  ok('多余字段丢弃，注入、偏移时区、账号密码代理均拒绝')
}

function testArgs() {
  console.log('启动参数')
  const env = { ...input({ timezone: 'Europe/Berlin', language: 'de-DE', brand: 'edge' }), id: randomUUID(), seed: 77, createdAt: 1 }
  const args = m.buildLaunchArgs('fingerprint', 'C:\\p', { mode: 'custom', server: 'socks5://h:1' }, env)
  for (const arg of ['--fingerprint=77', '--fingerprint-platform=windows', '--fingerprint-brand=Edge', '--timezone=Europe/Berlin', '--lang=de-DE', '--accept-lang=de-DE,de',
    '--proxy-server=socks5://h:1', '--webrtc-ip-handling-policy=disable_non_proxied_udp']) assert(args.includes(arg), arg)
  assert(!args.includes('--incognito'), '保留数据时不能用无痕模式')
  const wipe = m.buildLaunchArgs('fingerprint', 'C:\\p', { mode: 'system' }, { ...env, keepData: false, timezone: null, language: null })
  assert(wipe.includes('--incognito') && !wipe.some((arg) => /timezone|lang/.test(arg)))
  assert(![...args, ...wipe].some((arg) => /remote-debugging|no-sandbox|disable-web-security|headless/.test(arg)))
  assert(!m.buildLaunchArgs('ungoogled', 'C:\\p', { mode: 'system' }).some((arg) => /fingerprint/.test(arg)))
  ok('种子、品牌、时区、语言、代理齐全；临时窗口不带指纹参数')
}

function testStore() {
  console.log('环境列表文件')
  const file = path.join(tmp, 'store', 'environments.json')
  let changes = 0
  const store = m.createEnvironmentStore(file, path.join(path.dirname(file), 'environments'), () => changes++)
  assert.deepEqual([store.list(), store.error()], [[], undefined])
  const a = store.create(input()), b = store.create(input({ name: '乙' }))
  assert(a.seed !== b.seed && a.id !== b.id)
  store.update(a.id, { seed: 5, lastOpenedAt: 9 })
  assert.deepEqual(m.createEnvironmentStore(file, path.join(path.dirname(file), 'environments'), () => {}).list(), store.list(), '重新读取一致')
  store.remove(b.id)
  assert.throws(() => store.get(b.id), /找不到/)
  assert.equal(changes, 4)
  fs.mkdirSync(`${file}.tmp`)
  assert.throws(() => store.update(a.id, { seed: 6 }), /没能保存/)
  assert.equal(store.get(a.id).seed, 5, '写失败时内存不变')
  fs.rmdirSync(`${file}.tmp`)
  for (let i = store.list().length; i < 50; i++) store.create(input())
  assert.throws(() => store.create(input()), /最多创建 50/)
  ok('增删改、重读、写失败回退、数量上限')
  const good = fs.readFileSync(file, 'utf8')
  for (const text of ['', '{', '{"schema":2,"items":[]}', good.replace(/"seed":\d+/, '"seed":0'), good.replace(a.id, '../../x'), good.replace(/"brand":"chrome"/, '"brand":"x"')]) {
    fs.writeFileSync(file, text)
    const broken = m.createEnvironmentStore(file, path.join(path.dirname(file), 'environments'), () => {})
    assert(broken.error() && !broken.list().length)
    assert.throws(() => broken.create(input()), /已停止修改/)
    assert.equal(fs.readFileSync(file, 'utf8'), text, '损坏的文件原样保留')
  }
  ok('文件损坏时停止修改且不覆盖')
  fs.rmSync(file)
  const data = path.join(path.dirname(file), 'environments')
  assert(!m.createEnvironmentStore(file, data, () => {}).error(), '首次使用')
  fs.mkdirSync(data)
  assert(!m.createEnvironmentStore(file, data, () => {}).error(), '目录为空仍算首次使用')
  fs.mkdirSync(path.join(data, randomUUID()))
  const lost = m.createEnvironmentStore(file, data, () => {})
  assert(lost.error())
  assert.throws(() => lost.create(input()), /已停止修改/)
  ok('列表文件丢失但数据还在时，不当成首次使用')
}

const fake = path.join(tmp, 'fake.mjs')
fs.writeFileSync(fake, `
import fs from 'node:fs'; import path from 'node:path'
const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice(16)
const file = path.join(profile, 'Default', 'Cookies')
fs.appendFileSync(file, 'x')
if (process.argv[2] === 'crash') process.exit(7)
setInterval(() => {}, 1000)
`)
const engine = { id: 'fingerprint', name: '假内核', version: '1', exePath: process.execPath }
const sweepTimings = { youngMs: 0, sweepMs: 300, sweepMaxMs: 300 }
function manager(rootDir, { mode = 'run', retain, ...timings } = {}) {
  const value = m.createSessionManager({ rootDir, onChange() {}, retain }, {
    usesProfile: () => true, buildArgs: (...args) => [fake, mode, ...m.buildLaunchArgs(...args)],
    timings: { startupMs: 600, graceMs: 600, disposeGraceMs: 300, removeMs: 1500, residualMs: 1000, ...timings }
  })
  cleanups.push(() => value.dispose())
  return value
}
const environment = (patch) => ({ ...input(patch), id: randomUUID(), seed: 1, createdAt: 1 })

async function testSessions() {
  console.log('数据保留与清除（假浏览器）')
  const rootDir = path.join(tmp, 'environments')
  const sessions = manager(rootDir)
  const cookies = (env) => path.join(rootDir, env.id, 'profile', 'Default', 'Cookies')
  const size = (env) => fs.existsSync(cookies(env)) ? fs.statSync(cookies(env)).size : 0
  const state = (env) => sessions.list().find((item) => item.id === env.id)?.state
  const open = (env) => sessions.launch(engine, env.proxy, env)

  const keep = environment()
  assert.equal((await open(keep)).id, keep.id)
  assert(sessions.isActive(keep.id))
  await assert.rejects(open(keep), /已经打开/)
  await assert.rejects(sessions.purge(keep.id), /请先关闭/)
  await sessions.close(keep.id)
  assert.equal(state(keep), 'closed')
  assert.equal(size(keep), 1)
  const preferences = path.join(rootDir, keep.id, 'profile', 'Default', 'Preferences')
  fs.writeFileSync(preferences, '{"mine":1}')
  await open(keep); await sessions.close(keep.id)
  assert.equal(size(keep), 2, '第二次打开沿用上次的数据')
  assert.equal(fs.readFileSync(preferences, 'utf8'), '{"mine":1}', '不覆盖浏览器自己的设置')
  assert.equal(sessions.list().length, 1, '同一环境只留一条记录')
  ok('保留型：关闭后数据还在，重开沿用，使用中不能清除或重复打开')

  const crash = manager(rootDir, { mode: 'crash' })
  const failed = await crash.launch(engine, keep.proxy, keep)
  assert.equal(failed.state, 'failed')
  assert.equal(size(keep), 3)
  ok('保留型启动失败不删数据')

  const wipe = environment({ keepData: false })
  fs.mkdirSync(path.dirname(cookies(wipe)), { recursive: true })
  fs.writeFileSync(cookies(wipe), 'leftover')
  await open(wipe)
  assert.equal(size(wipe), 1, '上次异常退出的遗留不带进这一次')
  await sessions.close(wipe.id)
  assert.equal(state(wipe), 'clean')
  assert(!fs.existsSync(path.join(rootDir, wipe.id)))
  ok('清除型：先清遗留再打开，关闭后目录消失')

  await sessions.purge(keep.id)
  assert(!fs.existsSync(path.join(rootDir, keep.id)) && !state(keep))
  await sessions.purge(keep.id)
  ok('清空数据，重复清空无害')

  await open(keep); await sessions.close(keep.id)
  const handle = fs.openSync(cookies(keep), 'r')
  const outside = spawn('powershell.exe', ['-NoProfile', '-Command', "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','ReadWrite'); 'ready'; Start-Sleep 60"],
    { env: { ...process.env, LOCK_FILE: cookies(keep) }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  await new Promise((resolve) => outside.stdout.once('data', resolve))
  fs.closeSync(handle)
  await assert.rejects(sessions.purge(keep.id), /仍被占用/)
  assert(!sessions.isActive(keep.id), '失败后可以重试')
  await new Promise((resolve) => { outside.once('exit', resolve); outside.kill() })
  await sessions.purge(keep.id)
  ok('文件被占用时如实报错，释放后可重试')

  const target = path.join(tmp, 'precious')
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'f'), 'x')
  const linked = environment()
  fs.symlinkSync(target, path.join(rootDir, linked.id), 'junction')
  assert.equal((await open(linked)).state, 'failed')
  await assert.rejects(sessions.purge(linked.id), /没能全部清除/)
  assert(fs.existsSync(path.join(target, 'f')), '目录联接的目标没有被动')
  fs.rmdirSync(path.join(rootDir, linked.id))
  ok('数据目录被换成联接时拒绝启动，目标不受影响')
}

async function testSweep() {
  console.log('清扫')
  const make = (rootDir) => { const id = randomUUID(); fs.mkdirSync(path.join(rootDir, id, 'profile'), { recursive: true }); return id }
  const rootDir = path.join(tmp, 'sweep')
  const kept = make(rootDir), orphan = make(rootDir)
  await sleep(20)
  await manager(rootDir, { ...sweepTimings, retain: (id) => id === kept }).sweep()
  assert(fs.existsSync(path.join(rootDir, kept)) && !fs.existsSync(path.join(rootDir, orphan)))
  ok('保留的环境不动，无主目录清掉')

  const baseDir = path.join(tmp, 'service')
  const dir = path.join(baseDir, 'environments')
  const id = make(dir)
  const old = new Date(Date.now() - 3600_000)
  fs.writeFileSync(path.join(baseDir, 'environments.json'), '{broken')
  fs.utimesSync(path.join(dir, id), old, old)
  const service = new m.ExternalBrowserService({ baseDir, broadcast() {} })
  cleanups.push(() => service.dispose())
  const snapshot = await service.snapshot()
  assert(snapshot.environmentsError && !snapshot.environments.length)
  await service.sweep()
  assert(fs.existsSync(path.join(dir, id)))
  assert.throws(() => service.createEnvironment(input()), /已停止修改/)
  ok('列表文件损坏时服务不清扫任何环境数据')
}

async function testService() {
  console.log('服务：设置与数据的先后、并发、退出、调用来源')
  const baseDir = path.join(tmp, 'svc')
  const make = () => { const value = new m.ExternalBrowserService({ baseDir, broadcast() {} }); cleanups.push(() => value.dispose()); return value }
  let service = make()
  const profile = (env) => path.join(baseDir, 'environments', env.id, 'profile')
  const fill = (env) => { fs.mkdirSync(profile(env), { recursive: true }); fs.writeFileSync(path.join(profile(env), 'f'), 'x') }
  const env = service.createEnvironment(input({ keepData: false }))
  fill(env)
  await service.updateEnvironment(env.id, input({ keepData: true }))
  assert(!fs.existsSync(profile(env)), '崩溃残留不会变成要保留的数据')
  fill(env)
  await service.updateEnvironment(env.id, input({ name: '改名' }))
  assert(fs.existsSync(profile(env)), '没有切换保留方式时不动数据')
  ok('切换保留方式先清数据，其他修改不动数据')

  const launching = service.launchEnvironment(env.id)
  await service.updateEnvironment(env.id, input({ proxy: { mode: 'direct' } }))
  await assert.rejects(launching, /刚刚改过|尚未下载/)
  ok('打开途中改了设置不会用未经检查的代理启动')

  const pending = service.updateEnvironment(env.id, input({ keepData: false }))
  await service.dispose()
  await pending
  assert(!fs.existsSync(profile(env)))
  service = make()
  assert.equal((await service.snapshot()).environments[0].keepData, false)
  ok('清除途中退出：数据和设置一起收尾')

  const rootDir = path.join(tmp, 'race')
  const sessions = manager(rootDir)
  const target = environment()
  await sessions.launch(engine, target.proxy, target); await sessions.close(target.id)
  const purge = sessions.purge(target.id)
  await assert.rejects(sessions.retryCleanup(target.id), /正在清除/)
  await assert.rejects(sessions.launch(engine, target.proxy, target), /正在清除/)
  await purge
  ok('清空期间不能重试或打开')

  const frame = {}, sender = { mainFrame: frame }
  m.registerPrivateBrowserIpc({ privateBrowser: service, getWindow: () => ({ webContents: sender }) })
  const names = Object.keys(globalThis.ipcHandlers)
  assert(names.length >= 13)
  await globalThis.ipcHandlers['private-browser:get-state']({ sender, senderFrame: frame })
  for (const name of names) for (const event of [{ sender: { mainFrame: frame }, senderFrame: frame }, { sender, senderFrame: {} }, { sender, senderFrame: null }]) {
    assert.throws(() => globalThis.ipcHandlers[name](event, env.id, input()), /不接受/, name)
  }
  ok('只接受主窗口顶层页面的调用')
}

async function testReal(kernel) {
  console.log('真实内核')
  const baseDir = path.join(tmp, 'real')
  const release = m.FINGERPRINT_RELEASE
  const versionDir = path.join(baseDir, 'fingerprint-engines', `ungoogled-${release.tag}-x64`)
  fs.cpSync(kernel, versionDir, { recursive: true })
  const exe = fs.readFileSync(path.join(versionDir, 'chrome.exe'))
  fs.writeFileSync(path.join(versionDir, '.agentdeck-engine.json'), JSON.stringify({
    schema: 1, archiveSha256: release.archives.x64.sha256, exeBytes: exe.length, exeSha256: createHash('sha256').update(exe).digest('hex')
  }))
  // 画布用「文字 + 图形」：这个内核对单独的文字或色块不加噪声，不同环境结果相同
  // 起始页是 about:blank，用浏览器自己的设置指向本地探测页
  let report
  const server = http.createServer((req, res) => {
    if (req.url === '/r') { let body = ''; req.on('data', (part) => { body += part }).on('end', () => { res.end(); const value = JSON.parse(body); value.canvas = createHash('sha256').update(value.canvas).digest('hex').slice(0, 12); report?.({ ...value, language: req.headers['accept-language'] }) }); return }
    res.setHeader('content-type', 'text/html')
    res.setHeader('set-cookie', 'login=1; Max-Age=99999')
    res.end(`<script>(async()=>{const c=document.createElement('canvas');const x=c.getContext('2d');x.fillStyle='#f60';x.fillRect(100,1,62,20);x.fillStyle='#069';x.font='11pt Arial';x.fillText('Cwm fjordbank gly',2,15);x.fillStyle='rgba(102,204,0,0.2)';x.font='18pt Arial';x.fillText('Cwm fjordbank gly',4,45);const g=document.createElement('canvas').getContext('webgl');const d=g.getExtension('WEBGL_debug_renderer_info');
      await fetch('/r',{method:'POST',body:JSON.stringify({cookie:${JSON.stringify(req.headers.cookie ?? '')},canvas:c.toDataURL(),gpu:g.getParameter(d.UNMASKED_RENDERER_WEBGL),cores:navigator.hardwareConcurrency,memory:navigator.deviceMemory,zone:Intl.DateTimeFormat().resolvedOptions().timeZone,brands:navigator.userAgentData.brands.map(b=>b.brand).join()})})})()</script>`)
  }).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  cleanups.push(() => { server.close(); server.closeAllConnections() })
  const service = new m.ExternalBrowserService({ baseDir, broadcast() {} })
  cleanups.push(() => service.dispose())
  assert.equal((await service.snapshot()).fingerprint.state, 'ready')
  const url = `http://localhost:${server.address().port}/`
  const visit = async (env) => {
    const session = await service.launchEnvironment(env.id)
    assert.equal(session.state, 'running', session.error)
    const got = new Promise((resolve) => { report = resolve })
    // 同一数据目录再次启动会把网址交给已打开的浏览器，用户点外部链接也是这样
    execFileSync(path.join(versionDir, 'chrome.exe'), [`--user-data-dir=${path.join(baseDir, 'environments', env.id, 'profile')}`, ...(env.keepData ? [] : ['--incognito']), url], { timeout: 15_000 })
    const value = await Promise.race([got, sleep(20_000).then(() => { throw new Error('探测页没有返回') })])
    await sleep(500)
    await service.close(env.id)
    return value
  }
  const a = service.createEnvironment(input({ name: 'A', timezone: 'America/New_York', language: 'en-US', brand: 'edge' }))
  const b = service.createEnvironment(input({ name: 'B', keepData: false }))
  const a1 = await visit(a), a2 = await visit(a), b1 = await visit(b), b2 = await visit(b)
  const print = ({ cookie: _cookie, ...rest }) => rest
  console.log(`     A ${a1.gpu} · ${a1.cores} 核\n     B ${b1.gpu} · ${b1.cores} 核`)
  assert.deepEqual(print(a1), print(a2)); assert.deepEqual(print(b1), print(b2))
  assert.notEqual(a1.canvas, b1.canvas)
  assert(a1.zone === 'America/New_York' && a1.language.startsWith('en-US') && a1.brands.includes('Microsoft Edge') && b1.brands.includes('Google Chrome'))
  ok('同一环境重开指纹不变，两个环境不同；时区、语言、品牌生效')
  assert.deepEqual([a1.cookie, a2.cookie, b1.cookie, b2.cookie], ['', 'login=1', '', ''])
  let view = (await service.snapshot()).environments
  assert.deepEqual(view.map((item) => [item.hasData, item.session.state]), [[true, 'closed'], [false, 'clean']])
  ok('A 保留登录 Cookie；B 关闭即清除，目录不存在')
  service.renewFingerprint(a.id)
  const a3 = await visit(a)
  assert(a3.canvas !== a1.canvas && a3.cookie === 'login=1')
  await service.updateEnvironment(a.id, input({ name: 'A', keepData: false }))
  view = (await service.snapshot()).environments
  assert(!view[0].hasData && !view[0].keepData)
  await service.removeEnvironment(a.id)
  await assert.rejects(service.launchEnvironment(a.id), /找不到/)
  assert.equal((await service.snapshot()).environments.length, 1)
  ok('换指纹生效；改为关闭即清除会立即清掉数据；删除环境')
}

let failure
try {
  testInput(); testArgs(); testStore()
  await testSessions(); await testSweep(); await testService()
  const kernel = process.env.AGENTDECK_FINGERPRINT_KERNEL
  if (kernel) await testReal(kernel)
  else console.log('SKIP 真实内核（设置 AGENTDECK_FINGERPRINT_KERNEL 后运行）')
} catch (error) { failure = error }
for (const work of cleanups.reverse()) await Promise.resolve().then(work).catch(() => {})
await sleep(300)
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
if (failure) { console.error(failure); process.exit(1) }
console.log('smoke-private-environments 通过')
process.exit(0)
