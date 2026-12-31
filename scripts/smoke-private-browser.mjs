// 无痕浏览器会话核心：启动参数、入参校验、进程生命周期、删除安全，以及本机 Edge 真实用例。
// 只按进程号结束自己启动的进程；测试目录全部在系统临时目录。
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-private-browser.mjs')
await build({
  stdin: {
    contents: ['launch', 'input', 'policies', 'cleanup', 'sessions'].map((name) => `export * from './src/main/browser/external/${name}'`).join('\n'),
    resolveDir: root, loader: 'ts'
  },
  outfile, bundle: true, platform: 'node', format: 'esm', target: 'node18'
})
const {
  buildLaunchArgs, parseIncognitoLaunchInput, createSessionManager, createExternalSessionManager,
  querySessionProcesses, removeSessionDir, isSessionId, assertNoConflictingPolicy
} = await import(pathToFileURL(outfile).href)

const check = (condition, message) => {
  if (!condition) throw new Error(message)
  console.log(`  OK ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (test, message, ms = 20_000) => {
  const deadline = Date.now() + ms
  while (!await test()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`)
    await sleep(50)
  }
}
const rejects = async (work, pattern, message) => {
  const error = await Promise.resolve().then(work).then(() => null, (e) => e)
  check(error && pattern.test(error.message), message)
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck private-')))
const children = new Set()
const managers = []

async function testPolicies() {
  console.log('系统策略')
  const reader = (hklm, hkcu = '') => async (key) => key.startsWith('HKLM') ? hklm : hkcu
  const value = (name, type, data) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\Edge\r\n    ${name}    ${type}    ${data}\r\n`
  const run = (read, proxy = { mode: 'system' }) => () => assertNoConflictingPolicy('edge', proxy, read)
  await run(reader(''))()
  await run(reader(value('HomepageLocation', 'REG_SZ', 'x')), { mode: 'direct' })()
  await run(reader(value('InPrivateModeAvailability', 'REG_DWORD', '0x0')))()
  check(true, '没有冲突策略时放行')
  await rejects(run(reader(value('UserDataDir', 'REG_SZ', 'D:\\x'))), /数据目录/, '数据目录被策略指定时拒绝')
  await rejects(run(reader('', value('UserDataDir', 'REG_SZ', 'D:\\x'))), /数据目录/, '当前用户的策略同样检查')
  await rejects(run(reader(value('InPrivateModeAvailability', 'REG_DWORD', '0x1'))), /无痕模式/, '无痕模式被禁用时拒绝')
  const fixedProxy = value('ProxyMode', 'REG_SZ', 'direct')
  await rejects(run(reader(fixedProxy), { mode: 'custom', server: 'http://h:1' }), /代理/, '策略固定代理时拒绝指定代理')
  await rejects(run(reader('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\Edge\\ProxySettings\r\n'), { mode: 'direct' }), /代理/, '子键形式的代理策略也能识别')
  await run(reader(fixedProxy))()
  check(true, '策略固定代理时仍可跟随系统')
  await rejects(run(async () => { throw new Error('C:\\secret') }), /^无法确认/, '读不到策略时拒绝且不泄露原因')
  await assertNoConflictingPolicy('ungoogled', { mode: 'direct' })
  check(true, '真实注册表可读取')
}

function testArgs() {
  console.log('启动参数与入参校验')
  const dir = 'C:\\s p\\profile'
  const system = buildLaunchArgs('edge', dir, { mode: 'system' })
  for (const arg of [`--user-data-dir=${dir}`, '--inprivate', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-extensions', '--disable-background-networking', '--disable-background-mode', '--disable-component-update',
    '--disable-breakpad', '--disable-crash-reporter', '--no-pings', '--webrtc-ip-handling-policy=disable_non_proxied_udp']) {
    if (!system.includes(arg)) throw new Error(`缺少参数 ${arg}`)
  }
  check(system.at(-1) === 'about:blank', '参数齐全且以 about:blank 结尾')
  check(!system.some((arg) => /proxy-server/.test(arg)), 'system 不加代理参数')
  check(buildLaunchArgs('edge', dir, { mode: 'direct' }).includes('--no-proxy-server'), 'direct 强制直连')
  const custom = buildLaunchArgs('chrome', dir, { mode: 'custom', server: 'socks5://127.0.0.1:1080' })
  check(custom.includes('--proxy-bypass-list=<-loopback>'), '指定代理时本机地址也走代理')
  check(system.includes('--disable-features=msImplicitSignin') && !custom.includes('--disable-features=msImplicitSignin'), 'Edge 关闭账号自动登录')
  check(custom.includes('--proxy-server=socks5://127.0.0.1:1080') && !custom.includes('--no-proxy-server'), 'custom 使用指定代理')
  for (const id of ['ungoogled', 'chrome', 'brave']) {
    const args = buildLaunchArgs(id, dir, { mode: 'system' })
    if (!args.includes('--incognito') || args.includes('--inprivate')) throw new Error(`${id} 无痕参数不对`)
  }
  check(![...system, ...custom].some((arg) => /remote-debugging|no-sandbox|disable-web-security|headless|force-webrtc/.test(arg)), '禁用参数不出现')

  const parse = (server) => parseIncognitoLaunchInput({ engineId: 'edge', proxy: { mode: 'custom', server } })
  check(parse('SOCKS5://LocalHost:1080').proxy.server === 'socks5://localhost:1080', '合法代理被规范化')
  check(parseIncognitoLaunchInput({ engineId: 'edge', proxy: { mode: 'direct' }, url: 'x' }).url === undefined, '多余字段被丢弃')
  for (const bad of ['http://u:p@h:1', 'http://h:1/path', 'http://h:1 --no-sandbox', 'http://h:0', 'http://h:65536', 'http://h', 'ftp://h:1', '', null]) {
    let threw = false
    try { parse(bad) } catch { threw = true }
    if (!threw) throw new Error(`应拒绝代理 ${bad}`)
  }
  for (const bad of [null, {}, { engineId: 'firefox', proxy: { mode: 'system' } }, { engineId: 'edge', proxy: { mode: 'x' } }]) {
    let threw = false
    try { parseIncognitoLaunchInput(bad) } catch { threw = true }
    if (!threw) throw new Error('应拒绝无效入参')
  }
  check(true, '账号密码、路径、空格注入、非法端口和未知内核均被拒绝')
}

const fake = path.join(tmp, 'fake-browser.mjs')
fs.writeFileSync(fake, `
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
const mode = process.argv[2]
const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice(16)
fs.mkdirSync(path.join(profile, 'Default', 'Cache'), { recursive: true })
fs.writeFileSync(path.join(profile, 'Default', 'Cache', 'data'), 'x')
if (mode === 'crash') process.exit(7)
if (mode === 'zero') process.exit(0)
if (mode === 'relaunch') {
  spawn(process.execPath, [process.argv[1], 'run', ...process.argv.slice(3)], { detached: true, stdio: 'ignore' }).unref()
  setTimeout(() => process.exit(0), 100)
} else setInterval(() => {
  if (fs.existsSync(path.join(profile, 'quit'))) process.exit(0)
}, 50)
`)

const engine = { id: 'edge', name: '假浏览器', version: '1', exePath: process.execPath }
const system = { mode: 'system' }
const fast = { startupMs: 700, graceMs: 800, disposeGraceMs: 400, removeMs: 1500, residualMs: 1000 }
let seq = 0
function setup(mode, deps = {}) {
  const rootDir = path.join(tmp, `root-${++seq}`)
  const manager = createSessionManager({ rootDir, onChange() {} }, {
    usesProfile: () => true, buildArgs: (...args) => [fake, mode, ...buildLaunchArgs(...args)], ...deps, timings: { ...fast, ...deps.timings }
  })
  managers.push(manager)
  return { rootDir, manager, dir: (id) => path.join(rootDir, id), state: (id) => manager.list().find((s) => s.id === id) }
}
/** 独占打开文件；路径走环境变量，命令行里不出现 UUID */
async function lock(file) {
  const child = spawn('powershell.exe', ['-NoProfile', '-Command',
    "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','None'); 'ready'; Start-Sleep 120"],
  { env: { ...process.env, LOCK_FILE: file }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  children.add(child)
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('占用进程未就绪'))) })
  return () => new Promise((resolve) => { child.once('exit', resolve); child.kill() })
}
const makeSession = (rootDir) => {
  const id = randomUUID()
  const dir = path.join(rootDir, id)
  fs.mkdirSync(path.join(dir, 'profile'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile', 'f'), 'x')
  return { id, dir }
}
// 目录创建时间无法用 Node 回拨，清扫用例改为缩短「新目录」阈值
const sweepTimings = { youngMs: 1, sweepMs: 300, sweepMaxMs: 300 }

async function testLifecycle() {
  console.log('进程生命周期（假浏览器）')
  {
    const { manager, dir, state } = setup('run')
    const s = await manager.launch(engine, system)
    check(s.state === 'running' && isSessionId(s.id) && fs.existsSync(dir(s.id)), '启动后为 running')
    manager.list()[0].state = 'clean'
    check(state(s.id).state === 'running', 'list 返回副本')
    fs.writeFileSync(path.join(dir(s.id), 'profile', 'quit'), '')
    await until(() => state(s.id).state === 'clean', '正常退出后 clean')
    check(!fs.existsSync(dir(s.id)) && state(s.id).endedAt, '用户关窗后目录消失并记 clean')
    await manager.close(s.id)
    await rejects(() => manager.close(randomUUID()), /找不到/, '未知 id 抛中文错误')
    await rejects(() => manager.retryCleanup('x'), /找不到/, '重试未知 id 抛中文错误')
  }
  {
    // 与真实 Edge 一样很快出窗、很快被关
    const { manager, state } = setup('run', { timings: { quickExitMs: 300 } })
    const launching = manager.launch(engine, system)
    const id = manager.list()[0].id
    await sleep(500)
    fs.writeFileSync(path.join(tmp, `root-${seq}`, id, 'profile', 'quit'), '')
    await launching
    check(state(id).state === 'clean', '快速正常关窗不误报 failed')
  }
  for (const mode of ['crash', 'zero']) {
    const { manager, dir } = setup(mode, { timings: { quickExitMs: 3000 } })
    const s = await manager.launch(engine, system)
    check(s.state === 'failed' && /退出/.test(s.error) && !fs.existsSync(dir(s.id)), `${mode}：启动即退记 failed 且目录已清`)
  }
  {
    const { manager, dir } = setup('run')
    const s = await manager.launch({ ...engine, exePath: path.join(tmp, 'missing.exe') }, { mode: 'custom', server: 'http://secret-host:1' })
    check(s.state === 'failed' && !fs.existsSync(dir(s.id)), 'spawn 出错记 failed 且目录已清')
    check(!/missing|secret|[\\/]/.test(s.error), 'error 不含路径和代理')
  }
  {
    const { manager, dir, state } = setup('run')
    const s = await manager.launch(engine, system)
    const started = Date.now()
    await Promise.all([manager.close(s.id), manager.close(s.id)])
    check(state(s.id).state === 'clean' && !fs.existsSync(dir(s.id)) && Date.now() - started >= 700, '不响应温和关闭时强制结束，重复关闭幂等')
  }
  {
    const { manager, dir } = setup('run', { usesProfile: () => false, timings: { profileMs: 300 } })
    const s = await manager.launch(engine, system)
    await until(() => manager.list()[0].state === 'failed', '未使用会话目录时关闭')
    check(/没有使用本次会话目录/.test(manager.list()[0].error) && !fs.existsSync(dir(s.id)), '浏览器没用会话目录时关闭并记 failed，不报已清除')
  }
  {
    const { manager, dir, state } = setup('relaunch', { timings: { quickExitMs: 0 } })
    const s = await manager.launch(engine, system)
    check(s.state === 'running' && fs.existsSync(dir(s.id)), '浏览器换进程后会话仍为 running，目录未被删')
    await manager.close(s.id)
    check(state(s.id).state === 'clean' && !fs.existsSync(dir(s.id)), '换进程后的会话可以关闭并清除')
  }
  {
    const { manager, dir, state } = setup('run')
    const s = await manager.launch(engine, system)
    const file = path.join(dir(s.id), 'profile', 'locked')
    fs.writeFileSync(file, 'x')
    const unlock = await lock(file)
    await manager.close(s.id)
    check(state(s.id).state === 'residue' && state(s.id).leftoverFiles === 1, '文件被占用时记 residue 并给出剩余文件数')
    await unlock()
    await manager.retryCleanup(s.id)
    check(state(s.id).state === 'clean' && state(s.id).leftoverFiles === undefined && !fs.existsSync(dir(s.id)), '释放后重试成功')
    await manager.retryCleanup(s.id)
    check(state(s.id).state === 'clean', 'retryCleanup 对非 residue 无作用')
  }
  {
    let broken = true
    const { manager, dir, state } = setup('run', { query: async () => broken ? null : querySessionProcesses() })
    const s = await manager.launch(engine, system)
    await manager.close(s.id)
    check(state(s.id).state === 'residue' && fs.existsSync(dir(s.id)), '残留进程查询失败时不删目录')
    broken = false
    await manager.retryCleanup(s.id)
    check(state(s.id).state === 'clean', '查询恢复后重试成功')
  }
  {
    const { manager } = setup('run', { query: async () => [] })
    for (let i = 0; i < 23; i++) await manager.launch({ ...engine, exePath: path.join(tmp, 'missing.exe') }, system)
    const list = manager.list()
    check(list.length === 20 && list[0].startedAt >= list[19].startedAt, '已结束会话保留 20 条，新的在前')
  }
}

async function testSafety() {
  console.log('删除安全与清扫')
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(path.join(outside, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(outside, 'sub', 'keep'), 'keep')
  const intact = () => fs.readFileSync(path.join(outside, 'sub', 'keep'), 'utf8') === 'keep'

  const { rootDir, manager, dir } = setup('run', { timings: sweepTimings })
  await manager.sweep()
  check(manager.recovery() === undefined, '没有遗留时 recovery 为 undefined')
  const live = await manager.launch(engine, system)
  const inner = makeSession(rootDir)
  fs.symlinkSync(outside, path.join(inner.dir, 'profile', 'junction'), 'junction')
  const linkId = randomUUID()
  fs.symlinkSync(outside, path.join(rootDir, linkId), 'junction')
  fs.mkdirSync(path.join(rootDir, 'not-a-uuid'))
  fs.writeFileSync(path.join(rootDir, randomUUID()), 'file')
  const used = makeSession(rootDir)
  const user = spawn(process.execPath, [fake, 'run', `--user-data-dir=${path.join(used.dir, 'profile')}`], { stdio: 'ignore' })
  children.add(user)
  await sleep(300)
  await manager.sweep()
  check(!fs.existsSync(inner.dir) && intact(), '会话内的联接只摘除自身，目标完好')
  check(fs.lstatSync(path.join(rootDir, linkId)).isSymbolicLink() && intact(), '根目录下名字合法的联接不被处理')
  check(fs.existsSync(path.join(rootDir, 'not-a-uuid')), '非 UUID 目录不被处理')
  check(fs.existsSync(dir(live.id)), '本实例正在运行的会话不被清扫')
  check(fs.existsSync(used.dir) && manager.recovery().removed === 1 && manager.recovery().remaining === 1, '仍有进程使用的目录跳过并计入 remaining')
  user.kill()
  await until(() => !fs.existsSync(used.dir) && manager.recovery().remaining === 0, '占用解除后定时重试清完')
  check(manager.recovery().removed === 2, '占用解除后自动重试清完')
  check(!await removeSessionDir(rootDir, '..', 100) && !await removeSessionDir(rootDir, linkId, 100) && intact(), '删除函数拒绝非法名字和联接')
  await manager.close(live.id)

  const young = setup('run')
  const fresh = makeSession(young.rootDir)
  await young.manager.sweep()
  check(fs.existsSync(fresh.dir), '刚创建的目录不被清扫')

  const blind = setup('run', { timings: { ...sweepTimings, sweepMs: 60_000 }, query: async () => null })
  const unknown = makeSession(blind.rootDir)
  await sleep(20)
  await blind.manager.sweep()
  check(fs.existsSync(unknown.dir) && blind.manager.recovery().remaining === 1, '查询失败时清扫不删除')

  const real = path.join(tmp, 'real-root')
  const victim = makeSession(real)
  const linkedRoot = path.join(tmp, 'linked-root')
  fs.symlinkSync(real, linkedRoot, 'junction')
  const linked = createSessionManager({ rootDir: linkedRoot, onChange() {} }, { timings: sweepTimings })
  managers.push(linked)
  await sleep(20)
  await linked.sweep()
  check(fs.existsSync(victim.dir), '根目录本身是联接时拒绝清扫')
  const refused = await linked.launch(engine, system)
  check(refused.state === 'failed' && fs.readdirSync(real).length === 1, '根目录是联接时拒绝启动')
}

async function testDispose() {
  console.log('退出收尾')
  const { rootDir, manager } = setup('run')
  await Promise.all([manager.launch(engine, system), manager.launch(engine, system)])
  const racing = manager.launch(engine, system)
  const started = Date.now()
  await Promise.all([manager.dispose(), manager.dispose()])
  const s = await racing
  check(Date.now() - started < 8000 && fs.readdirSync(rootDir).length === 0, `并行关闭并清完（${Date.now() - started}ms）`)
  check(s.state === 'clean' && manager.list().every((item) => item.state === 'clean'), '启动中的会话没有漏掉')
  await rejects(() => manager.launch(engine, system), /正在退出/, 'dispose 后拒绝启动')

  const slow = setup('run')
  const late = slow.manager.launch(engine, system)
  await sleep(300)
  await slow.manager.dispose()
  await late
  check(fs.readdirSync(slow.rootDir).length === 0, '进程刚启动时退出也能清完')

  const stuck = setup('run', { query: () => new Promise(() => {}), timings: { disposeMs: 1500 } })
  await stuck.manager.launch(engine, system)
  const begin = Date.now()
  await stuck.manager.dispose()
  check(Date.now() - begin < 2500, '清理卡住时退出仍有上限')
}

function scan(dir, marker) {
  const result = { files: 0, hits: [], unreadable: 0 }
  const needles = [Buffer.from(marker, 'utf8'), Buffer.from(marker, 'utf16le')]
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      result.files++
      try {
        const data = fs.readFileSync(full)
        if (needles.some((needle) => data.includes(needle))) result.hits.push(path.relative(dir, full))
      } catch { result.unreadable++ }
    }
  }
  walk(dir)
  return result
}

async function testEdge() {
  const exePath = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map((base) => path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((file) => fs.existsSync(file))
  if (!exePath) { console.log('跳过：本机没有 Edge，真实用例未执行'); return }
  console.log('真实 Edge')
  const marker = `adpriv${randomUUID().replaceAll('-', '')}`
  let report
  const server = http.createServer((req, res) => {
    if (req.url === '/report') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => { report = JSON.parse(body); res.end() })
    } else if (req.url === '/cached') {
      res.writeHead(200, { 'cache-control': 'max-age=3600', 'content-type': 'text/plain' }).end(marker.repeat(2000))
    } else if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `c=${marker}; Max-Age=3600` }).end(`<title>${marker}</title><script>
(async () => {
  document.cookie = 'j=${marker}; max-age=3600'
  localStorage.setItem('k', '${marker}')
  const cached = (await (await fetch('/cached')).text()).length
  const candidates = []
  const pc = new RTCPeerConnection({ iceServers: [] })
  pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) candidates.push(e.candidate.candidate) }
  pc.createDataChannel('x')
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise((r) => { const t = setInterval(() => { if (pc.iceGatheringState === 'complete') { clearInterval(t); r() } }, 50); setTimeout(r, 5000) })
  await fetch('/report', { method: 'POST', body: JSON.stringify({ candidates, gathering: pc.iceGatheringState, cached, cookie: document.cookie, storage: localStorage.getItem('k') }) })
})()
</script>`)
    } else res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const rootDir = path.join(tmp, 'edge root')
  let after
  let edgePrefs
  const manager = createSessionManager({ rootDir, onChange() {} }, {
    buildArgs: (...args) => [...buildLaunchArgs(...args), `http://127.0.0.1:${server.address().port}/`, '--window-position=-2400,-2400'],
    remove: (base, id, ms) => {
      after ??= scan(path.join(base, id), marker)
      edgePrefs ??= JSON.parse(fs.readFileSync(path.join(base, id, 'profile', 'Default', 'Preferences'), 'utf8'))
      return removeSessionDir(base, id, ms)
    }
  })
  managers.push(manager)
  const s = await manager.launch({ id: 'edge', name: 'Edge', exePath }, { mode: 'direct' })
  check(s.state === 'running', 'Edge 启动为 running')
  const dir = path.join(rootDir, s.id)
  await until(() => report, '页面回报', 30_000)
  check(report.cookie.includes(marker) && report.storage === marker && report.cached > 0, 'Cookie、localStorage、缓存资源均已写入')
  check(report.gathering === 'complete' && report.candidates.length === 0, 'WebRTC 候选为空')
  await sleep(3000)
  const before = scan(dir, marker)
  const kinds = (await querySessionProcesses() ?? []).filter((item) => item.sessionId === s.id).map((item) => item.kind)
  check(kinds.filter((kind) => kind === 'main').length === 1 && kinds.includes('child'), `能识别 Edge 主进程与子进程（共 ${kinds.length} 个）`)
  check(before.hits.length === 0, `运行中扫描 ${before.files} 个文件，0 命中（${before.unreadable} 个被占用读不到）`)
  const started = Date.now()
  await manager.close(s.id)
  const elapsed = Date.now() - started
  const end = manager.list()[0]
  check(end.state === 'clean' && !fs.existsSync(dir), `关闭后目录消失（${elapsed}ms）`)
  check(after.files > 0 && after.unreadable === 0 && after.hits.length === 0, `退出后、删除前扫描 ${after.files} 个文件，0 命中且全部可读`)
  const control = path.join(tmp, 'control')
  fs.mkdirSync(control)
  fs.writeFileSync(path.join(control, 'a'), marker)
  fs.writeFileSync(path.join(control, 'b'), Buffer.from(marker, 'utf16le'))
  check(scan(control, marker).hits.length === 2, '对照：扫描方法能查出两种编码的标记')
  check(edgePrefs?.search?.suggest_enabled === false && edgePrefs?.download?.prompt_for_download === true && Object.keys(edgePrefs).length > 2,
    'Edge 接受预写的首选项并在其上续写')
  server.closeAllConnections()
  server.close()
}

let failure
try {
  testArgs()
  await testPolicies()
  if (process.platform !== 'win32') console.log('跳过：非 Windows，进程与真实浏览器用例未执行')
  else {
    check(typeof createExternalSessionManager({ rootDir: tmp, onChange() {} }).launch === 'function', '公开入口可用')
    await testLifecycle()
    await testSafety()
    await testDispose()
    await testEdge()
  }
} catch (error) {
  failure = error
} finally {
  await Promise.allSettled(managers.map((manager) => manager.dispose()))
  for (const child of children) child.kill()
  await sleep(200)
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { console.log('提示：临时目录未能完全删除') }
}
if (failure) console.error(failure)
else console.log('smoke-private-browser 通过')
process.exit(failure ? 1 : 0)
