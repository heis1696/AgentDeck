// agy CLI 账号快捷切换冒烟（假命令执行器注入，零网络/零真实 logout/login，不打扰本机登录态）：
// 覆盖：login --status 解析（已登录/未登录/未安装）、授权 URL 提取（缩进/ANSI/尾部空白容忍）、
// login_hint 追加与 host 不匹配不追加、已是目标账号不触发 logout、切换全流程
// （awaiting_code → submitCode → done）、错误授权码 → failed、15s URL 超时 → failed、
// cancel、等待 authUrl/退出期间取消立即 settle（不推进 15s/60s 假定时器）、
// 10 分钟闲置自动取消、新会话取消旧会话，以及 agy-account:* IPC 参数校验、
// 运行中任务守卫与 agy-account:changed 广播接线。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-account-smoke-'))
const outdir = path.join(tmpRoot, 'out')

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const rejects = async (promise, label) => {
  try {
    await promise
    ok(false, label)
  } catch {
    ok(true, label)
  }
}
const throws = (fn, label) => {
  try {
    fn()
    ok(false, label)
  } catch {
    ok(true, label)
  }
}

// electron 垫片：ipcMain.handle 收进 map，BrowserWindow/shell/app 录调用
const ipcHandlers = new Map()
const broadcasts = []
const openedUrls = []
const quitHooks = []

const commonBuild = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent' }
const electronShim = {
  name: 'fixture-electron',
  setup(plugin) {
    plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture-electron' }))
    plugin.onLoad({ filter: /.*/, namespace: 'fixture-electron' }, () => ({
      loader: 'js',
      contents: `
        export const ipcMain = { handle: (channel, handler) => globalThis.__agyAccountSmoke.handlers.set(channel, handler) }
        export const BrowserWindow = { getAllWindows: () => [{ webContents: { send: (...args) => globalThis.__agyAccountSmoke.broadcasts.push(args) } }] }
        export const shell = { openExternal: (url) => { globalThis.__agyAccountSmoke.openedUrls.push(String(url)); return Promise.resolve() } }
        export const app = { once: (event, hook) => { globalThis.__agyAccountSmoke.quitHooks.push({ event, hook }) } }
      `
    }))
  }
}
await build({ ...commonBuild, entryPoints: [path.join(root, 'src/main/backends/agy-account.ts')], outfile: path.join(outdir, 'manager.cjs') })
await build({ ...commonBuild, entryPoints: [path.join(root, 'src/main/ipc/agy-account.ts')], outfile: path.join(outdir, 'ipc.cjs'), plugins: [electronShim] })
globalThis.__agyAccountSmoke = { handlers: ipcHandlers, broadcasts, openedUrls, quitHooks }

const { parseAgyLoginStatus, extractAgyAuthUrl, withLoginHint, AgyAccountManager } = await import(pathToFileURL(path.join(outdir, 'manager.cjs')).href)
const { registerAgyAccountIpc, broadcastAgyAccountStatus, parseAgyTargetEmail, findRunningAgyTask } = await import(pathToFileURL(path.join(outdir, 'ipc.cjs')).href)

// === 假基建 ===
const AUTH_URL = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&code_challenge=abc&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=a+b'

/** 假 agy CLI：记录一次性命令调用，登录态用一个内存邮箱模拟（不跑真实 logout/login） */
function makeFakeCli({ signedInEmail = null } = {}) {
  const state = { email: signedInEmail }
  const commands = []
  return {
    state,
    commands,
    resolveCli: () => ({ command: 'agy', prefixArgs: [], origin: 'fake' }),
    async runCommand(args) {
      commands.push([...args])
      if (args[0] === 'login' && args.includes('--status')) {
        if (!state.email) return { code: 1, stdout: 'Error: not signed in.', stderr: '' }
        return { code: 0, stdout: `Signed in as ${state.email} (Google OAuth).\n`, stderr: '' }
      }
      if (args[0] === 'logout') {
        state.email = null
        return { code: 0, stdout: 'Signed out.', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: `unexpected command: ${args.join(' ')}` }
    }
  }
}

/** 假交互式登录进程：启动后打印授权 URL；授权码落 stdin 后可脚本化换登录态/退出码 */
function makeSpawner({ printUrl = true, onStdin, exitOnKill = true } = {}) {
  const processes = []
  return {
    processes,
    spawnLogin(args, handlers) {
      const proc = {
        args,
        stdinLines: [],
        killed: false,
        exited: false,
        killCode: 0,
        handlers,
        writeStdin(chunk) {
          for (const line of String(chunk).split('\n')) if (line) this.stdinLines.push(line)
          onStdin?.(this, chunk)
        },
        kill() {
          this.killed = true
          if (exitOnKill && !this.exited) {
            this.exited = true
            handlers.onExit(this.killCode)
          }
        }
      }
      processes.push(proc)
      if (printUrl) {
        // 注意：假进程没有真实 I/O 撑住事件循环，这里必须保持定时器 ref，否则 Node 会提前退出
        setTimeout(() => {
          handlers.onData('Open this URL in a browser to sign in with Google:\n\n')
          handlers.onData(`    ${AUTH_URL}  \n\n`)
          handlers.onData('Paste the authorization code (or full callback URL) and press Enter:')
        }, 0)
      }
      return proc
    }
  }
}

/** 假定时器：不自动走钟，测试手动 fire；clear 打 cleared 标记 */
function makeTimers() {
  const pending = []
  return {
    pending,
    timers: {
      start: (fn, ms) => { const t = { fn, ms, cleared: false }; pending.push(t); return t },
      clear: (t) => { t.cleared = true }
    },
    /** 触发第一个未清除且间隔为 ms 的定时器（返回是否命中） */
    fire(ms) {
      const t = pending.find((x) => !x.cleared && x.ms === ms)
      if (!t) return false
      t.cleared = true
      t.fn()
      return true
    }
  }
}

function makeManager(cli, spawner, timers) {
  const changes = []
  const manager = new AgyAccountManager({
    resolveCli: cli.resolveCli,
    runCommand: cli.runCommand,
    spawnLogin: spawner.spawnLogin,
    now: () => 0,
    timers: timers.timers,
    onChange: (status) => changes.push({ ...status })
  })
  return { manager, changes }
}

/** 授权码写回即视为登录成功并退出的假进程行为（全流程用） */
const successStdin = (cli) => (proc) => { cli.state.email = 'b@x.com'; proc.exited = true; proc.handlers.onExit(0) }

try {
  // === 1. 纯函数 ===
  console.log('纯函数校验：')
  const signed = parseAgyLoginStatus('Signed in as User@Example.com (Google OAuth).')
  ok(signed.signedIn === true && signed.email === 'User@Example.com', 'parseAgyLoginStatus 已登录解析出邮箱')
  const unsigned = parseAgyLoginStatus('Error: not signed in.')
  ok(unsigned.signedIn === false && unsigned.email === null, 'parseAgyLoginStatus 未登录返回 false/null')
  ok(parseAgyLoginStatus('').signedIn === false, 'parseAgyLoginStatus 空输出视为未登录')

  const ansiOutput = [
    'Open this URL in a browser to sign in with Google:',
    '',
    '  \x1b[36mhttps://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=first&scope=x  \x1b[0m',
    '  https://accounts.google.com/o/oauth2/auth?client_id=second'
  ].join('\n')
  const url = extractAgyAuthUrl(ansiOutput)
  ok(url === 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=first&scope=x', 'extractAgyAuthUrl 去缩进/ANSI/尾部空白并取第一个 URL')
  ok(extractAgyAuthUrl('no url here') === null, 'extractAgyAuthUrl 无 URL 返回 null')
  ok(extractAgyAuthUrl('see https://example.com/other and https://accounts.google.com/late') === 'https://accounts.google.com/late', 'extractAgyAuthUrl 跳过非 Google 域名取 accounts.google.com')

  const hinted = withLoginHint(`${AUTH_URL}&login_hint=old@example.com`, 'New@Example.com')
  ok(new URL(hinted).searchParams.get('login_hint') === 'New@Example.com', 'withLoginHint 追加/覆盖 login_hint')
  ok(withLoginHint('https://example.com/oauth?x=1', 'a@b.com') === 'https://example.com/oauth?x=1', 'withLoginHint host 不匹配时原样返回')
  ok(withLoginHint(AUTH_URL, undefined) === AUTH_URL && withLoginHint(AUTH_URL, '  ') === AUTH_URL, 'withLoginHint 邮箱为空时原样返回')
  ok(withLoginHint('not a url', 'a@b.com') === 'not a url', 'withLoginHint 非法 URL 原样返回')

  // === 2. status 解析 ===
  console.log('status 解析：')
  {
    const cli = makeFakeCli({ signedInEmail: 'a@x.com' })
    const { manager } = makeManager(cli, makeSpawner(), makeTimers())
    const status = await manager.status()
    ok(status.installed === true && status.email === 'a@x.com', '已登录：installed=true 且带邮箱')
    ok(JSON.stringify(cli.commands.at(-1)) === JSON.stringify(['login', '--status']), 'status 走 agy login --status')

    const offCli = makeFakeCli()
    const off = await makeManager(offCli, makeSpawner(), makeTimers()).manager.status()
    ok(off.installed === true && off.email === null, '未登录：installed=true 且 email=null')

    const missingCli = makeFakeCli()
    const missing = await makeManager({ ...missingCli, resolveCli: () => null }, makeSpawner(), makeTimers()).manager.status()
    ok(missing.installed === false && missing.email === null, '未安装：installed=false')
    ok(missingCli.commands.length === 0, '未安装时不产生命令调用')
  }

  // === 3. 已是目标账号：不 logout 直接 done ===
  console.log('已是目标账号短路：')
  {
    const cli = makeFakeCli({ signedInEmail: 'a@x.com' })
    const spawner = makeSpawner()
    const { manager, changes } = makeManager(cli, spawner, makeTimers())
    const view = await manager.startSwitch('A@X.Com')
    ok(view.state === 'done' && view.email === 'a@x.com' && view.authUrl === null, '大小写不敏感命中目标账号 → done 视图')
    ok(JSON.stringify(cli.commands) === JSON.stringify([['login', '--status']]), '只跑了一次 status，不执行 logout')
    ok(spawner.processes.length === 0, '不启动 login 进程')
    ok(view.sessionId === '', '短路 done 无会话 id')
    ok(changes.at(-1)?.email === 'a@x.com', '短路 done 广播当前登录态')
  }

  // === 4. 切换全流程：logout → awaiting_code → submitCode → done ===
  console.log('切换全流程：')
  {
    const cli = makeFakeCli({ signedInEmail: 'a@x.com' })
    const spawner = makeSpawner({ onStdin: successStdin(cli) })
    const timers = makeTimers()
    const { manager, changes } = makeManager(cli, spawner, timers)
    const view = await manager.startSwitch('b@x.com')
    ok(cli.commands.some((args) => args[0] === 'logout'), '已登录时先执行 logout')
    ok(spawner.processes.length === 1 && JSON.stringify(spawner.processes[0].args) === JSON.stringify(['login', '--no-browser']), 'spawn agy login --no-browser')
    ok(view.state === 'awaiting_code' && view.authUrl === AUTH_URL && view.targetEmail === 'b@x.com', '收到授权 URL → awaiting_code 视图')
    ok(changes.at(-1)?.email === null, 'awaiting_code 阶段广播未登录状态')
    ok(timers.pending.some((t) => !t.cleared && t.ms === 600_000), '进入 awaiting_code 后挂 10 分钟闲置定时器')

    const done = await manager.submitCode(view.sessionId, '  CODE123  ')
    ok(spawner.processes[0].stdinLines.includes('CODE123'), '授权码 trim 后原样写入 stdin')
    ok(done.state === 'done' && done.email === 'b@x.com' && done.authUrl === null, '登录复查成功 → done 且填邮箱')
    ok(done.sessionId === view.sessionId, 'done 视图保留会话 id')
    ok(changes.at(-1)?.email === 'b@x.com', 'done 时广播新邮箱')
    ok(manager.cancel(view.sessionId).ok === false, '终态后清理会话：cancel 返回 ok=false')

    const view2 = await manager.startSwitch('c@x.com')
    await rejects(manager.submitCode(view2.sessionId, '   '), '空授权码报错')
    await rejects(manager.submitCode('no-such-id', 'code'), '未知会话 id 报错')
    manager.cancel(view2.sessionId)
  }

  // === 5. 错误授权码 → failed ===
  console.log('错误授权码：')
  {
    const cli = makeFakeCli()
    const spawner = makeSpawner({
      onStdin: (proc) => {
        proc.handlers.onData('\x1b[31mError: invalid_grant\x1b[0m\n')
        proc.killCode = 1
        proc.exited = true
        proc.handlers.onExit(1)
      }
    })
    const { manager } = makeManager(cli, spawner, makeTimers())
    const view = await manager.startSwitch('b@x.com')
    const failed = await manager.submitCode(view.sessionId, 'wrong-code')
    ok(failed.state === 'failed' && failed.email === null, '登录复查未登录 → failed')
    ok((failed.error ?? '').includes('Error: invalid_grant'), `error 取进程输出末尾且已去 ANSI (${failed.error})`)
    ok(spawner.processes[0].killed, '终态后 kill 残留进程')
  }

  // === 6. 15s 内没等到 URL → failed ===
  console.log('授权 URL 超时：')
  {
    const cli = makeFakeCli()
    const spawner = makeSpawner({ printUrl: false })
    const timers = makeTimers()
    const { manager } = makeManager(cli, spawner, timers)
    const pending = manager.startSwitch('b@x.com')
    await new Promise((resolve) => setTimeout(resolve, 20))
    ok(timers.pending.some((t) => !t.cleared && t.ms === 15_000), '等 URL 期间挂 15s 定时器')
    timers.fire(15_000)
    const view = await pending
    ok(view.state === 'failed' && view.authUrl === null, '15s 超时 → failed')
    ok(spawner.processes[0].killed, '超时后 kill 登录进程')
    await rejects(manager.submitCode(view.sessionId, 'code'), '超时会话不能再提交授权码')
  }

  // === 7. cancel 与闲置自动取消 ===
  console.log('取消与闲置：')
  {
    const cli = makeFakeCli()
    const spawner = makeSpawner()
    const timers = makeTimers()
    const { manager } = makeManager(cli, spawner, timers)
    ok(manager.cancel('no-such-id').ok === false, 'cancel 未知会话返回 ok=false')
    const view = await manager.startSwitch('b@x.com')
    ok(manager.cancel(view.sessionId).ok === true && spawner.processes[0].killed, 'cancel kill 进程并返回 ok=true')
    await rejects(manager.submitCode(view.sessionId, 'code'), '取消后不能再提交授权码')

    const view2 = await manager.startSwitch('b@x.com')
    ok(timers.fire(600_000), '闲置定时器在册')
    ok(manager.cancel(view2.sessionId).ok === false, '闲置 10 分钟自动取消后会话已清理')
    ok(spawner.processes[1].killed, '闲置取消同样 kill 登录进程')

    const view3 = await manager.startSwitch('b@x.com')
    for (const t of timers.pending) t.cleared = true
    ok(manager.cancel(view3.sessionId).ok === true, '手动清理最后一个会话')
  }

  // === 7b. 等待中取消立即 settle（回归：finish 摘钩子吞掉退出事件会让等待方死等 15s/60s 超时） ===
  console.log('等待中取消立即唤醒：')
  {
    // 形态一：start() 等授权 URL 期间被取消（dispose 内部即 cancel 当前会话）
    const cli = makeFakeCli()
    const spawner = makeSpawner({ printUrl: false })
    const timers = makeTimers()
    const { manager } = makeManager(cli, spawner, timers)
    const pending = manager.startSwitch('b@x.com')
    await new Promise((resolve) => setTimeout(resolve, 20))
    ok(timers.pending.some((t) => !t.cleared && t.ms === 15_000), '等待 authUrl 期间 15s 定时器在册')
    manager.dispose()
    const woke = await Promise.race([
      pending.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200))
    ])
    ok(woke, '取消后 start() 立即 settle（未推进 15s 假定时器）')
    const view = woke ? await pending : null
    ok(view?.state === 'cancelled', '等待期取消 → cancelled 终态')
    ok(!timers.pending.some((t) => !t.cleared && t.ms === 15_000), '15s 定时器已清（未走超时路径）')
    ok(timers.pending.every((t) => t.cleared), '无残留定时器')
    ok(spawner.processes[0].killed && spawner.processes[0].exited, '取消后无残留登录进程')
    ok(manager.cancel('whatever').ok === false, '取消后会话已不在册')

    // 形态二：submitCode() 等退出期间被取消（假进程不回显退出，exited 只能靠 onExit/超时醒来）
    const cli2 = makeFakeCli()
    const spawner2 = makeSpawner()
    const timers2 = makeTimers()
    const { manager: manager2 } = makeManager(cli2, spawner2, timers2)
    const view2 = await manager2.startSwitch('b@x.com')
    const submitting = manager2.submitCode(view2.sessionId, 'CODE1')
    manager2.cancel(view2.sessionId)
    const submitWoke = await Promise.race([
      submitting.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200))
    ])
    ok(submitWoke, '取消后 submitCode() 立即 settle（未推进 60s 假定时器）')
    const done2 = submitWoke ? await submitting : null
    ok(done2?.state === 'cancelled', '交换期取消 → cancelled 终态')
    ok(!timers2.pending.some((t) => !t.cleared && t.ms === 60_000), '60s 定时器已清（未走超时路径）')
    ok(timers2.pending.every((t) => t.cleared), '无残留定时器')
    ok(spawner2.processes[0].killed && spawner2.processes[0].exited, '取消后无残留登录进程')
    ok(manager2.cancel(view2.sessionId).ok === false, '取消后会话已不在册')
  }

  // === 8. 新会话开始前取消旧会话 ===
  console.log('会话互斥：')
  {
    const cli = makeFakeCli()
    const spawner = makeSpawner()
    const { manager } = makeManager(cli, spawner, makeTimers())
    await manager.startSwitch('b@x.com')
    const second = await manager.startSwitch('c@x.com')
    ok(spawner.processes.length === 2 && spawner.processes[0].killed, '新的开始前先取消旧的（旧进程被 kill）')
    ok(second.state === 'awaiting_code' && second.targetEmail === 'c@x.com', '新会话正常进入 awaiting_code')
    manager.cancel(second.sessionId)
  }

  // === 8b. 切换独占跨管理器生效，终态与进程退出分别推进 ===
  console.log('跨管理器目录独占与进程退出：')
  {
    const cli = makeFakeCli()
    const spawner = makeSpawner({ exitOnKill: false })
    const { manager } = makeManager(cli, spawner, makeTimers())
    await manager.startSwitch('a@x.com')
    const replacing = manager.startSwitch('b@x.com')
    ok(spawner.processes[0].killed && cli.commands.length === 1, '同一管理器替换时先取消旧登录，等待其实际退出')
    spawner.processes[0].handlers.onExit(-1)
    const next = await replacing
    ok(next.state === 'awaiting_code' && spawner.processes.length === 2, '旧登录退出后自动启动替换会话')
    const cancelled = manager.startSwitch('c@x.com')
    manager.dispose()
    ok((await cancelled).state === 'cancelled', '等待旧登录退出时 dispose 立即撤销新会话')
    spawner.processes[1].handlers.onExit(-1)
    ok((await manager.status()).installed && spawner.processes.length === 2, '释放后不会补启动已撤销的替换会话')
  }
  {
    const cli = makeFakeCli({ signedInEmail: 'a@x.com' })
    const spawner = makeSpawner({ exitOnKill: false })
    const timers = makeTimers()
    const { manager } = makeManager(cli, spawner, timers)
    const otherCli = makeFakeCli({ signedInEmail: 'other@x.com' })
    const other = makeManager(otherCli, makeSpawner(), makeTimers()).manager
    const view = await manager.startSwitch('b@x.com')
    const blocked = await other.startSwitch('c@x.com')
    await other.status()
    ok(blocked.state === 'failed' && /使用中/.test(blocked.error) && !otherCli.commands.length, '其他管理器在授权期跳过 status 并拒绝切号')
    const pending = manager.submitCode(view.sessionId, 'CODE')
    timers.fire(60_000)
    const failed = await pending
    const proc = spawner.processes[0]
    ok(failed.state === 'failed' && proc.killed && cli.commands.length === 2, '交换超时先失败，登录进程尚在退出时不复查 status')
    ok((await other.startSwitch('c@x.com')).state === 'failed' && !otherCli.commands.length, '收到 kill 请求后仍保留独占')
    proc.handlers.onExit(-1)
    const next = await other.startSwitch('c@x.com')
    proc.handlers.onExit(-1)
    ok(next.state === 'awaiting_code' && (await manager.startSwitch('d@x.com')).state === 'failed', '真实退出后可切换，重复的退出回调不会释放新会话')
    other.cancel(next.sessionId)
  }
  {
    const cli = makeFakeCli({ signedInEmail: 'a@x.com' })
    const spawner = makeSpawner()
    const timers = makeTimers()
    let finishStatus
    const status = new Promise((resolve) => { finishStatus = resolve })
    const { manager } = makeManager({ ...cli, runCommand: () => status }, spawner, timers)
    const pending = manager.startSwitch('b@x.com')
    manager.dispose()
    const other = makeManager(cli, makeSpawner(), makeTimers()).manager
    ok((await other.startSwitch('b@x.com')).state === 'failed' && !cli.commands.length, '准备阶段被取消后仍等待在途 status 退出')
    finishStatus({ code: 0, stdout: 'Signed in as a@x.com (Google OAuth).', stderr: '' })
    ok((await pending).state === 'cancelled' && !spawner.processes.length && !cli.commands.length, '取消后迟到的 status 不触发 logout 或 login')
    ok((await other.status()).email === 'a@x.com', '准备阶段的进程退出后释放占用')
  }
  {
    const cli = makeFakeCli()
    const timers = makeTimers()
    const failedSpawn = { spawnLogin: () => { throw new Error('fake spawn failed') } }
    const { manager } = makeManager(cli, failedSpawn, timers)
    const failed = await manager.startSwitch('b@x.com')
    ok(failed.state === 'failed' && /fake spawn failed/.test(failed.error) && timers.pending.every((timer) => timer.cleared), '登录启动抛错后清空定时器并释放独占')
    const spawner = makeSpawner()
    const other = makeManager(cli, spawner, makeTimers()).manager
    const view = await other.startSwitch('b@x.com')
    spawner.processes[0].handlers.onExit(1)
    ok(view.state === 'awaiting_code' && !other.cancel(view.sessionId).ok && (await manager.status()).installed, '等授权码时进程提前退出立即收尾并释放')
  }

  // === 9. IPC 层：注册、参数校验、运行中任务守卫、代开授权页、状态广播 ===
  console.log('IPC 层：')
  {
    ok(parseAgyTargetEmail(undefined) === undefined, 'parseAgyTargetEmail undefined 放行')
    ok(parseAgyTargetEmail(' a@b.com ') === 'a@b.com', 'parseAgyTargetEmail trim 后放行')
    throws(() => parseAgyTargetEmail(123), 'parseAgyTargetEmail 非字符串拒绝')
    throws(() => parseAgyTargetEmail('noat'), 'parseAgyTargetEmail 不含 @ 拒绝')
    throws(() => parseAgyTargetEmail(`${'x'.repeat(254)}@a.com`), 'parseAgyTargetEmail 超过 254 拒绝')

    const tasks = [
      { id: 't1', title: 'zcode 任务', status: 'running', backend: 'zcode' },
      { id: 't2', title: 'agy 直连任务', status: 'running', backend: 'agy' },
      { id: 't3', title: '已完成 agy 任务', status: 'done', backend: 'agy' }
    ]
    ok(findRunningAgyTask(tasks, []).id === 't2', '守卫命中 backend=agy 的运行中任务')
    ok(findRunningAgyTask([{ id: 't4', title: '队员任务', status: 'running', backend: 'zcode', agentId: 'ag_agy' }], [{ id: 'ag_agy', backend: 'agy' }])?.id === 't4', '守卫命中队员 backend=agy 的运行中任务')
    ok(findRunningAgyTask([{ id: 't5', title: '队员任务', status: 'running', backend: 'zcode', agentId: 'ag_z' }], [{ id: 'ag_agy', backend: 'agy' }]) === null, '非 agy 队员不命中守卫')

    // 真实 AgyAccountManager（假 CLI）经 registerAgyAccountIpc 接线：顺带验证广播与代开授权页
    const cli = makeFakeCli()
    const spawner = makeSpawner({ onStdin: successStdin(cli) })
    const { manager } = makeManager(cli, spawner, makeTimers())
    const runningTasks = [{ id: 't9', title: '正在跑的 agy 任务', status: 'running', backend: 'agy' }]
    registerAgyAccountIpc({
      agyAccounts: manager,
      store: { list: () => runningTasks },
      agents: [],
      getWindow: () => null
    })
    ok(quitHooks.some((h) => h.event === 'before-quit'), '注册 before-quit 清理钩子')

    const start = ipcHandlers.get('agy-account:switch-start')
    const submit = ipcHandlers.get('agy-account:switch-submit')
    const cancel = ipcHandlers.get('agy-account:switch-cancel')
    const status = ipcHandlers.get('agy-account:status')
    ok(!!start && !!submit && !!cancel && !!status, '四个 agy-account:* handler 全部注册')

    await rejects(start(null, 'x@y.com'), '有 agy 任务正在运行时拒绝切换')
    ok(!spawner.processes.length, '守卫拒绝时不触达 manager')

    runningTasks[0] = { id: 't10', title: 'zcode 任务', status: 'running', backend: 'zcode' }
    const view = await start(null, 'b@x.com')
    ok(view.state === 'awaiting_code' && view.authUrl === AUTH_URL, '非 agy 任务运行中不拦切换')
    const opened = new URL(openedUrls[0] ?? '')
    ok(opened.hostname === 'accounts.google.com' && opened.searchParams.get('login_hint') === 'b@x.com', 'awaiting_code 时主进程代开带 login_hint 的授权页')

    // 状态广播接线：broadcastAgyAccountStatus 是 register 默认 onChange，payload 只含 installed/email
    broadcastAgyAccountStatus({ installed: true, email: 'b@x.com' })
    ok(broadcasts.at(-1)?.[0] === 'agy-account:changed', 'agy-account:changed 频道广播')
    ok(JSON.stringify(Object.keys(broadcasts.at(-1)[1]).sort()) === JSON.stringify(['email', 'installed']), '广播 payload 只含 installed/email（无凭据字段）')

    throws(() => submit(null, view.sessionId, '   '), 'IPC 空授权码拒绝')
    throws(() => submit(null, view.sessionId, 42), 'IPC 非字符串授权码拒绝')
    throws(() => submit(null, view.sessionId, 'c'.repeat(4097)), 'IPC 授权码超长拒绝')
    throws(() => submit(null, '', 'code'), 'IPC 空会话 id 拒绝')
    const done = await submit(null, view.sessionId, 'CODE')
    ok(done.state === 'done' && done.email === 'b@x.com', 'IPC switch-submit 全流程走通')

    await rejects(start(null, 123), 'IPC targetEmail 非字符串拒绝')
    await rejects(start(null, 'noat'), 'IPC targetEmail 不含 @ 拒绝')
    const noTarget = await start(null, undefined)
    ok(noTarget.state === 'awaiting_code' && noTarget.targetEmail === null, 'targetEmail 缺省放行')
    ok(new URL(openedUrls.at(-1)).searchParams.get('login_hint') === null, '无目标邮箱时不追加 login_hint')
    ok((await cancel(null, noTarget.sessionId)).ok === true, 'switch-cancel 转发 manager')
    ok((await cancel(null, 'other')).ok === false, 'switch-cancel 未知会话返回 ok=false')
    cli.state.email = 'b@x.com' // 上一步缺省切换已 logout，重新置登录态供 status 复查
    ok((await status(null)).email === 'b@x.com', 'agy-account:status 转发 manager')

    // before-quit 清理钩子真会 dispose（此刻无活动会话，属幂等空跑）
    quitHooks.at(-1).hook()
    ok(true, 'before-quit 钩子可安全执行')
  }
} finally {
  delete globalThis.__agyAccountSmoke
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

if (failures) {
  console.error(`\n❌ AGY ACCOUNT SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ AGY ACCOUNT SMOKE PASSED')
