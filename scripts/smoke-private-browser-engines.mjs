#!/usr/bin/env node
/**
 * 无痕浏览器内核管理冒烟：本机浏览器发现 + 托管内核的下载、校验、解压、恢复、删除。
 * 只用本地 127.0.0.1 服务器和临时目录里的小 zip，不访问外网，不碰真实 userData。
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.platform !== 'win32') {
  console.log('[skip] 无痕浏览器只支持 Windows')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
// 目录带中文，覆盖用户名含中文时的解压
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-smoke-内核-'))
let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '[ok]' : '[FAIL]'} ${msg}`)
  if (!cond) failed++
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
async function until(check, label, ms = 20_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`等待超时：${label}`)
    await sleep(5)
  }
}
const message = (promise) => promise.then(() => null, (error) => error.message)
process.on('uncaughtException', (error) => ok(false, `uncaughtException: ${error.stack}`))
process.on('unhandledRejection', (error) => ok(false, `unhandledRejection: ${error?.stack ?? error}`))

function makeZip(name, files) {
  const src = path.join(work, `src-${name}`)
  for (const [file, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, 'pkg', file)), { recursive: true })
    fs.writeFileSync(path.join(src, 'pkg', file), data)
  }
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['--format', 'zip', '-cf', '../out.zip', 'pkg'], { cwd: src })
  const data = fs.readFileSync(path.join(work, 'out.zip'))
  fs.rmSync(path.join(work, 'out.zip'))
  return data
}

const EXE = crypto.randomBytes(300_000)
const good = makeZip('good', { 'chrome.exe': EXE, 'locales/zh-CN.pak': 'pak' })
const noExe = makeZip('noexe', { 'readme.txt': crypto.randomBytes(1000) })

// ---------- 本地服务器：每个用例替换 handler ----------
let requests = []
let handler
const server = http.createServer((req, res) => {
  requests.push(req.headers.range ?? '')
  handler(req, res, requests.length)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/engine.zip`

const full = (res, data) => { res.writeHead(200, { 'content-length': data.length }); res.end(data) }
const ranged = (req, res, data) => {
  const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0)
  if (!start) return full(res, data)
  res.writeHead(206, { 'content-length': data.length - start, 'content-range': `bytes ${start}-${data.length - 1}/${data.length}` })
  res.end(data.subarray(start))
}
/** 发送前 count 字节后停住；cut=true 时随后断开 */
const partial = (res, data, count, cut) => {
  res.writeHead(200, { 'content-length': data.length })
  res.write(data.subarray(0, count), () => { if (cut) setTimeout(() => res.destroy(), 50) })
}

let mod
let caseId = 0
const managers = []
function setup({ data = good, dir, tag = '1.2.3.4-1.1', onChange, ...deps } = {}) {
  requests = []
  dir ??= path.join(work, `case-${++caseId}`)
  const states = []
  const manager = mod.createEngineManagerWithDeps({
    managedDir: dir, fingerprintDir: `${dir}-fingerprint`,
    onChange: () => {
      const { state } = manager.managed()
      if (states.at(-1) !== state) { states.push(state); onChange?.(state, manager) }
    }
  }, {
    release: { version: tag.split('-')[0], tag, archives: { x64: { url, bytes: data.length, sha256: sha256(data) } } },
    arch: 'x64', env: {}, retryDelaysMs: [10, 10, 10], stallMs: 5000, ...deps
  })
  managers.push(manager)
  const name = `ungoogled-${tag}-x64`
  return { manager, dir, states, name, versionDir: path.join(dir, name), part: path.join(dir, `${name}.part`) }
}
const settled = (t) => until(() => ['ready', 'failed'].includes(t.manager.managed().state), '安装结束')
const entries = (t) => (fs.existsSync(t.dir) ? fs.readdirSync(t.dir) : [])
async function installed(options) {
  handler = (req, res) => ranged(req, res, good)
  const t = setup(options)
  t.manager.install()
  await settled(t)
  return t
}

const cases = {
  async '正常安装'() {
    const t = setup()
    handler = (req, res) => full(res, good)
    ok(t.manager.managed().state === 'absent', '初始为 absent')
    ok(/尚未下载/.test(await message(t.manager.resolve('ungoogled'))), '未安装时 resolve 拒绝')
    t.manager.install()
    t.manager.install()
    await settled(t)
    ok(t.states.join() === 'downloading,verifying,extracting,ready', `状态依次变化：${t.states}`)
    t.manager.install()
    await sleep(50)
    ok(requests.length === 1, '重复 install 只下载一次')
    const engine = await t.manager.resolve('ungoogled')
    ok(fs.readFileSync(engine.exePath).equals(EXE) && engine.version === '1.2.3.4', 'resolve 返回正确文件与版本')
    ok(fs.existsSync(path.join(t.versionDir, 'locales', 'zh-CN.pak')), '子目录已解压')
    await until(() => entries(t).length === 1, '压缩包清理')
    ok(entries(t)[0] === t.name, '只留版本目录')
    t.manager.managed().state = 'failed'
    ok(t.manager.managed().state === 'ready', 'managed() 返回副本')
    ok((await t.manager.list())[0].available, 'list 显示可用')
    ok(setup({ dir: t.dir }).manager.managed().state === 'ready', '重启后直接就绪')
  },
  async '哈希不符'() {
    const bad = Buffer.from(good)
    bad[bad.length >> 1] ^= 1
    handler = (req, res) => full(res, bad)
    const t = setup()
    t.manager.install()
    await settled(t)
    const status = t.manager.managed()
    ok(status.state === 'failed' && status.error === '下载的文件校验不通过，已删除', '状态与文案')
    ok(entries(t).length === 0 && !t.states.includes('extracting'), '文件已删除且未解压')
    ok(await message(t.manager.resolve('ungoogled')) !== null, 'resolve 拒绝')
    handler = (req, res) => full(res, good)
    t.manager.install()
    await settled(t)
    ok(t.manager.managed().state === 'ready', '失败后可重新安装')
  },
  async '大小超限'() {
    // 无 content-length 的分块响应，一直发送
    let sent = 0
    handler = (req, res) => {
      const timer = setInterval(() => { sent += 65536; res.write(Buffer.alloc(65536)) }, 1)
      res.on('close', () => clearInterval(timer))
    }
    const t = setup()
    let max = 0
    const timer = setInterval(() => { max = Math.max(max, t.manager.managed().receivedBytes ?? 0) }, 1)
    t.manager.install()
    await settled(t)
    clearInterval(timer)
    ok(t.manager.managed().state === 'failed' && requests.length === 1, `超限即失败，不重试（服务端已发 ${sent}）`)
    ok(max <= good.length && entries(t).length === 0, '接收量不超过预期且文件已删除')
    handler = (req, res) => full(res, Buffer.concat([good, good]))
    const declared = setup()
    declared.manager.install()
    await settled(declared)
    ok(declared.manager.managed().state === 'failed' && entries(declared).length === 0, '声明大小不符时不写盘')
  },
  async '断线后续传'() {
    handler = (req, res, n) => (n === 1 ? partial(res, good, 100_000, true) : ranged(req, res, good))
    const t = setup()
    t.manager.install()
    await settled(t)
    ok(t.manager.managed().state === 'ready', '安装成功')
    ok(requests.length === 2 && requests[1] === 'bytes=100000-', `第二次请求带 Range：${requests[1]}`)
  },
  async '停滞超时后续传'() {
    handler = (req, res, n) => (n === 1 ? partial(res, good, 100_000, false) : ranged(req, res, good))
    const t = setup({ stallMs: 300 })
    t.manager.install()
    await settled(t)
    ok(t.manager.managed().state === 'ready' && requests[1] === 'bytes=100000-', '停滞后重试并续传')
    // 底层完全不响应中止时也要能退出
    const dead = setup({ stallMs: 50, fetch: () => new Promise(() => {}) })
    dead.manager.install()
    await settled(dead)
    ok(dead.manager.managed().state === 'failed', '请求永久挂起时有限次重试后失败')
  },
  async '服务端不支持 Range'() {
    handler = (req, res, n) => (n === 1 ? partial(res, good, 100_000, true) : full(res, good))
    const t = setup()
    t.manager.install()
    await settled(t)
    ok(t.manager.managed().state === 'ready' && requests[1] !== '', '收到 200 全量时从头写入')
  },
  async '416 与错位的 206'() {
    for (const [label, status, headers] of [
      ['416', 416, {}],
      ['错位的 206', 206, { 'content-range': `bytes 0-${good.length - 1}/${good.length}` }]
    ]) {
      const t = setup()
      fs.mkdirSync(t.dir)
      fs.writeFileSync(t.part, good.subarray(0, 5000))
      handler = (req, res) => (req.headers.range ? res.writeHead(status, headers).end() : full(res, good))
      t.manager.install()
      await settled(t)
      ok(t.manager.managed().state === 'ready' && requests.join('|') === 'bytes=5000-|', `${label}：丢弃残件后重新下载`)
    }
  },
  async '服务器错误'() {
    handler = (req, res) => res.writeHead(404).end()
    const t = setup()
    t.manager.install()
    await settled(t)
    ok(requests.length === 1, '404 不重试')
    ok(!/http:|127\.0|[A-Z]:\\/.test(t.manager.managed().error), `错误不含网址和路径：${t.manager.managed().error}`)
    handler = (req, res) => res.writeHead(503).end()
    requests = []
    t.manager.install()
    await settled(t)
    ok(requests.length === 4, '503 有限次重试')
  },
  async '取消后立即重装'() {
    handler = (req, res, n) => (n === 1 ? partial(res, good, 100_000, false) : ranged(req, res, good))
    const t = setup()
    t.manager.install()
    await until(() => t.manager.managed().receivedBytes === 100_000, '收到部分数据')
    const cancelled = t.manager.cancelInstall()
    ok(t.manager.managed().state === 'absent', '取消后回到 absent')
    t.manager.install()
    await cancelled
    ok(t.manager.managed().state !== 'absent', '旧任务收尾没有覆盖新任务状态')
    await settled(t)
    ok(t.manager.managed().state === 'ready' && requests[1] === 'bytes=100000-', '新任务续传并就绪')
    ok(t.states.join() === 'downloading,absent,downloading,verifying,extracting,ready', `状态序列：${t.states}`)

    const p = setup()
    handler = (req, res) => partial(res, good, 100_000, false)
    p.manager.install()
    await until(() => p.manager.managed().receivedBytes === 100_000, '收到部分数据')
    await p.manager.cancelInstall()
    ok(fs.statSync(p.part).size === 100_000, '取消后保留 .part')
    fs.renameSync(p.part, `${p.part}x`)
    ok(true, '取消返回时文件句柄已释放')
  },
  async '解压中取消'() {
    handler = (req, res) => full(res, good)
    let cancelled
    const t = setup({ onChange: (state, m) => { if (state === 'extracting') setTimeout(() => { cancelled = m.cancelInstall() }, 5) } })
    t.manager.install()
    await until(() => cancelled, '开始取消')
    await cancelled
    const { state } = t.manager.managed()
    // 小包可能在取消前已装完，两种结果都合法，但状态必须与磁盘一致
    ok(state === 'absent' ? entries(t).join() === `${t.name}.part` : state === 'ready', `状态与磁盘一致（${state}）`)
  },
  async '解压失败'() {
    for (const [label, data] of [['损坏的压缩包', crypto.randomBytes(5000)], ['缺少 chrome.exe', noExe]]) {
      handler = (req, res) => full(res, data)
      const t = setup({ data })
      t.manager.install()
      await settled(t)
      ok(t.manager.managed().state === 'failed', `${label}：${t.manager.managed().error}`)
      ok(entries(t).every((name) => name.endsWith('.part')), `${label}：不留解压目录`)
    }
  },
  async '半成品恢复'() {
    const t = setup()
    fs.mkdirSync(t.versionDir, { recursive: true })
    fs.writeFileSync(path.join(t.versionDir, 'chrome.exe'), EXE)
    fs.mkdirSync(`${t.versionDir}.tmp-abc123`)
    fs.writeFileSync(t.part, good)
    const again = setup({ dir: t.dir })
    ok(again.manager.managed().state === 'absent', '没有完成标记不算就绪')
    again.manager.install()
    await settled(again)
    ok(again.manager.managed().state === 'ready' && requests.length === 0, '完整的 .part 直接校验安装，不重新下载')
    await until(() => entries(t).length === 1, '残留清理')
    ok(true, '残留解压目录已清理')
  },
  async 'chrome.exe 被改动'() {
    const t = await installed()
    const exe = path.join(t.versionDir, 'chrome.exe')
    const changed = Buffer.from(EXE)
    changed[0] ^= 1
    fs.writeFileSync(exe, changed)
    ok(/重新下载/.test(await message(t.manager.resolve('ungoogled'))), '同大小改动被拒绝')
    ok(t.manager.managed().state === 'failed', '状态改为 failed')
    t.manager.install()
    await settled(t)
    ok(fs.readFileSync((await t.manager.resolve('ungoogled')).exePath).equals(EXE), '重新安装后恢复')
    fs.rmSync(exe)
    ok(/重新下载/.test(await message(t.manager.resolve('ungoogled'))), '文件缺失被拒绝')
  },
  async '删除'() {
    const t = await installed()
    const other = path.join(t.dir, 'user-file.txt')
    fs.writeFileSync(other, 'keep')
    // 占用：工作目录在版本目录内的进程会阻止改名
    const { spawn } = await import('node:child_process')
    const holder = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)'], { cwd: t.versionDir, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((resolve) => holder.stdout.once('data', resolve))
    ok(/正在使用/.test(await message(t.manager.remove())), '被占用时报错')
    ok(t.manager.managed().state === 'ready' && await message(t.manager.resolve('ungoogled')) === null, '占用时内核保持完整可用')
    holder.kill()
    await new Promise((resolve) => holder.once('close', resolve))
    const outside = path.join(work, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep')
    fs.symlinkSync(outside, path.join(t.versionDir, 'link'), 'junction')
    fs.symlinkSync(outside, path.join(t.dir, 'ungoogled-1.0.0.0-1.1-x64'), 'junction')
    await t.manager.remove()
    ok(t.manager.managed().state === 'absent' && entries(t).join() === 'user-file.txt', '内核已删除，其他文件保留')
    ok(fs.existsSync(path.join(outside, 'keep.txt')), '不跟随目录联接')
  },
  async '旧版本清理'() {
    const t = await installed()
    const next = await installed({ dir: t.dir, tag: '1.2.3.10-1.1' })
    await until(() => entries(next).length === 1, '旧版本清理')
    ok(entries(next)[0] === next.name, '新版本就绪后删除旧版本')
  },
  async '不支持的架构与退出'() {
    const t = setup({ arch: 'ia32' })
    ok(!t.manager.managed().supported, 'ia32 不支持')
    const d = setup()
    handler = (req, res) => partial(res, good, 1000, false)
    d.manager.install()
    await until(() => d.manager.managed().receivedBytes === 1000, '收到部分数据')
    const start = Date.now()
    await d.manager.dispose()
    ok(Date.now() - start < 2000 && d.states.join() === 'downloading', 'dispose 及时返回且不再通知')
  },
  async '本机浏览器'() {
    const pf = path.join(work, 'pf')
    const x86 = path.join(work, 'x86')
    const edgeDir = path.join(x86, 'Microsoft', 'Edge', 'Application')
    for (const v of ['159.0.4402.9', '159.0.4402.78', '99.0.0.1', 'SetupMetrics']) fs.mkdirSync(path.join(edgeDir, v), { recursive: true })
    const exe = path.join(edgeDir, 'msedge.exe')
    fs.writeFileSync(exe, 'x')
    const { manager } = setup({ env: { ProgramFiles: pf, 'ProgramFiles(x86)': x86, LOCALAPPDATA: 'relative' } })
    const list = await manager.list()
    ok(list.map((item) => item.id).join() === 'ungoogled,edge,chrome,brave', '固定顺序返回四个')
    ok(list.map((item) => item.available).join() === 'false,true,false,false', '可用状态正确')
    ok(list[1].version === '159.0.4402.78', `版本按数字取最高：${list[1].version}`)
    ok(!JSON.stringify(list).includes('msedge.exe'), 'list 不含路径')
    ok((await manager.resolve('edge')).exePath === exe, 'resolve 返回路径')
    fs.rmSync(exe)
    ok((await manager.list())[1].available, '短时缓存生效')
    ok(/未找到 Microsoft Edge/.test(await message(manager.resolve('edge'))), 'resolve 重新核实文件')
    ok(!(await manager.list())[1].available, '核实失败后缓存失效')
  }
}

try {
  const outfile = path.join(work, 'engines.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/browser/external/engines.ts')],
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node20', logLevel: 'silent'
  })
  mod = (await import(pathToFileURL(outfile).href)).default
  for (const [name, run] of Object.entries(cases)) {
    console.log(name)
    try { await run() } catch (error) { ok(false, error.stack) }
  }
} finally {
  await Promise.all(managers.map((manager) => manager.dispose()))
  server.closeAllConnections()
  server.close()
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
console.log(failed ? `失败 ${failed} 项` : '全部通过')
process.exit(failed ? 1 : 0)
