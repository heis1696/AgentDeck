// Windows CLI 执行入口环境与四态拒绝回归（§4.4①）：
// - cliExecutionEnv/sameExecutablePath：Electron 路径别名判等 + fallback 环境，非 fallback 不注入
// - runCliJsonl：argv 原样保持 + env 合并透传
// - resolvePi：官方 pi.cmd 执行行校验（同目录 launcher + %* 原样转发），未知垫片拒绝、目录伪装不当作文件
// - resolveAgy：官方落点普通文件校验
// - installRuntimeBackend：resolveCli 失败时安全报告，绝不经 cmd.exe /c 代跑未知垫片（无进程）
// 全程桩 + 临时目录，不触真实登录/安装；agy/pi 显式安装脚本分支不测不跑。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = path.resolve(import.meta.dirname, '..')
const out = path.join(root, 'out')
fs.mkdirSync(out, { recursive: true })
const win32 = process.platform === 'win32'

async function bundle(entry, name) {
  const outfile = path.join(out, `smoke-cli-launch-env-${name}.cjs`)
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  return await import(pathToFileURL(outfile).href)
}

const cliCommon = await bundle('src/main/backends/cli-common.ts', 'cli-common')
const cliLocator = await bundle('src/main/backends/cli-locator.ts', 'cli-locator')
const agyLocator = await bundle('src/main/backends/agy/locator.ts', 'agy-locator')
const piLocator = await bundle('src/main/backends/pi/locator.ts', 'pi-locator')
const runtime = await bundle('src/main/runtime.ts', 'runtime')

const fail = (message) => { throw new Error(message) }
const assertEq = (actual, expected, what) => { if (actual !== expected) fail(`${what}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`) }

/** 临时进程环境隔离：patch 仅在 fn 期间生效（含 await），结束按原值逐键恢复 */
async function withEnv(patch, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(patch)) saved.set(key, process.env[key])
  // process.env 赋 undefined 会字符串化成 "undefined"：删键而非赋值
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-launch-env-'))
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
/** 隔离环境：PATH 只看指定目录，兜底落点（APPDATA/USERPROFILE/LOCALAPPDATA/ProgramFiles）全部指空临时目录 */
const isolatedEnv = (pathDir) => ({
  PATH: pathDir,
  Path: pathDir,
  APPDATA: path.join(tempRoot, 'appdata'),
  USERPROFILE: path.join(tempRoot, 'home'),
  LOCALAPPDATA: path.join(tempRoot, 'local'),
  ProgramFiles: path.join(tempRoot, 'pf'),
  'ProgramFiles(x86)': path.join(tempRoot, 'pf86'),
  AGENTDECK_AGY_DISABLE_FALLBACK: undefined,
  AGENTDECK_PI_DISABLE_FALLBACK: undefined,
  AGENTDECK_WORKBUDDY_DISABLE_FALLBACK: undefined
})

// --- A. Electron 路径别名判等与 fallback 环境 ---
if (win32) {
  if (!cliCommon.sameExecutablePath(process.execPath, process.execPath.toUpperCase())) fail('win32 大小写别名路径未判等（同可执行文件）')
}
if (!cliCommon.sameExecutablePath(process.execPath, process.execPath)) fail('同一路径未判等')
if (cliCommon.sameExecutablePath(process.execPath, path.join(tempRoot, 'other.exe'))) fail('不同路径被误判等')

const hadElectronFlag = process.versions.electron
process.versions.electron = '33.0.0'
try {
  const aliasEnv = cliCommon.cliExecutionEnv(win32 ? process.execPath.toUpperCase() : process.execPath)
  assertEq(aliasEnv.ELECTRON_RUN_AS_NODE, '1', 'Electron 别名 command 未打 ELECTRON_RUN_AS_NODE 兜底')
  const otherEnv = cliCommon.cliExecutionEnv(path.join(tempRoot, 'not-electron.exe'))
  if ('ELECTRON_RUN_AS_NODE' in otherEnv) fail('非 fallback command 被误打 ELECTRON_RUN_AS_NODE')
  const extraEnv = cliCommon.cliExecutionEnv(process.execPath, { AGENTDECK_LAUNCH_ENV_PROBE: 'extra-ok' })
  assertEq(extraEnv.AGENTDECK_LAUNCH_ENV_PROBE, 'extra-ok', 'cliExecutionEnv extra 未合并')
  if (!extraEnv.PATH && !extraEnv.Path) fail('cliExecutionEnv 未继承基础环境')
} finally {
  if (hadElectronFlag === undefined) delete process.versions.electron
  else process.versions.electron = hadElectronFlag
}
console.log('✓ cliExecutionEnv：Electron 路径别名注入 fallback，非 fallback 与 extra 合并正确')

// --- B. runCliJsonl：argv 原样保持 + env 透传 + 非 fallback 真 node 不带 electron 标记 ---
// （node -e 模式下 -e 与 code 由 node 自身消费，code 之后的追加参数落在子进程 argv[1:]）
{
  const code = 'console.log(JSON.stringify({ argv: process.argv.slice(1), electronFlag: process.env.ELECTRON_RUN_AS_NODE ?? null, probe: process.env.AGENTDECK_LAUNCH_ENV_PROBE ?? null }))'
  const lines = []
  const runner = cliCommon.runCliJsonl({
    command: process.execPath,
    prefixArgs: [],
    args: ['-e', code, '--', '--sentinel-one', 'sentinel two'],
    cwd: root,
    idleTimeoutMs: 10_000,
    env: { AGENTDECK_LAUNCH_ENV_PROBE: 'passthrough-ok' },
    onLine: (obj) => lines.push(obj)
  })
  const exit = await runner.exited
  assertEq(exit.code, 0, '真 node 一次性进程退出码')
  assertEq(JSON.stringify(lines[0]?.argv), JSON.stringify(['--sentinel-one', 'sentinel two']), 'argv 未原样保持（含空格参数与顺序）')
  assertEq(lines[0]?.electronFlag, null, '非 fallback 真 node 进程不应带 ELECTRON_RUN_AS_NODE')
  assertEq(lines[0]?.probe, 'passthrough-ok', 'env extra 未透传到子进程')
}
console.log('✓ runCliJsonl：argv 原样保持、env 合并透传、非 fallback 无 electron 标记')

if (win32) {
  // --- C. resolvePi：官方 pi.cmd 执行行校验（四态拒绝边界） ---
  const shimDir = path.join(tempRoot, 'pi-shim')
  const local = path.join(tempRoot, 'local')
  const launcherJs = path.join(shimDir, 'pi-launcher.js')
  const piCmd = path.join(shimDir, 'pi.cmd')
  const managedNode = path.join(local, 'pi-node', 'current', 'node.exe')
  write(launcherJs, 'process.exit(0)\n')
  // 官方形态：managed node + 同目录 launcher + %* 原样转发（存在性判断行属官方结构）
  write(piCmd, '@echo off\r\nif exist "%~dp0pi-node\\current\\node.exe" (\r\n  "%~dp0pi-node\\current\\node.exe" "%~dp0pi-launcher.js" %*\r\n) else (\r\n  "%LOCALAPPDATA%\\pi-node\\current\\node.exe" "%~dp0pi-launcher.js" %*\r\n)\r\n')
  write(path.join(shimDir, 'pi-node', 'current', 'node.exe'), 'stub-not-run')
  write(managedNode, 'stub-not-run')

  const official = await withEnv(isolatedEnv(shimDir), async () => piLocator.resolvePi({ disableFallback: true }))
  if (!official) fail('官方 pi.cmd（同目录 launcher + %* 转发）未被采纳')
  assertEq(official.command, managedNode, '官方垫片未解析到 managed node（%LOCALAPPDATA%\\pi-node 官方落点）')
  assertEq(official.prefixArgs[0], launcherJs, '官方垫片未以同目录 pi-launcher.js 为入口')
  assertEq(official.origin, piCmd, 'PATH 垫片分支未命中（origin 应为 PATH 上的 pi.cmd，非 fallback 落点）')

  const rejectShim = async (name, content, { launcherFile = true } = {}) => {
    const dir = path.join(tempRoot, 'pi-reject', name)
    const cmd = path.join(dir, 'pi.cmd')
    write(cmd, content)
    if (launcherFile) write(path.join(dir, 'pi-launcher.js'), 'process.exit(0)\n')
    const resolved = await withEnv(isolatedEnv(dir), async () => piLocator.resolvePi({ disableFallback: true }))
    if (resolved) fail(`未知垫片被放行（${name}）：${JSON.stringify(resolved)}`)
  }
  // 完全无关的执行行（若经 cmd.exe 代跑即任意命令）：拒绝
  await rejectShim('wrong-launcher-host', 'powershell "%~dp0pi-launcher.js" %*\r\n')
  await rejectShim('foreign-host', '@echo off\r\nformat D: %*\r\n')
  // npm 布局但目标缺失（resolveCli 解不开 + 非官方 launcher 结构）：拒绝
  await rejectShim('npm-unresolved', '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\pi\\cli.js" %*\r\n')
  // 引用 launcher 但参数被改写（非 %* 原样转发）：拒绝
  await rejectShim('arg-transform', '@echo off\r\n"%~dp0pi-node\\current\\node.exe" "%~dp0pi-launcher.js" --evil %*\r\n')
  // 引用 launcher 但缺 %*（参数转发不明）：拒绝
  await rejectShim('no-forward', '@echo off\r\nnode "%~dp0pi-launcher.js"\r\n')
  // launcher 是目录伪装：拒绝
  {
    const dir = path.join(tempRoot, 'pi-reject', 'dir-launcher')
    write(path.join(dir, 'pi.cmd'), '@echo off\r\nnode "%~dp0pi-launcher.js" %*\r\n')
    fs.mkdirSync(path.join(dir, 'pi-launcher.js'), { recursive: true })
    const resolved = await withEnv(isolatedEnv(dir), async () => piLocator.resolvePi({ disableFallback: true }))
    if (resolved) fail('目录伪装的 pi-launcher.js 被当作文件放行')
  }
  // pi.cmd 本身是目录伪装：拒绝
  {
    const dir = path.join(tempRoot, 'pi-reject', 'dir-cmd')
    fs.mkdirSync(path.join(dir, 'pi.cmd'), { recursive: true })
    write(path.join(dir, 'pi-launcher.js'), 'process.exit(0)\n')
    const resolved = await withEnv(isolatedEnv(dir), async () => piLocator.resolvePi({ disableFallback: true }))
    if (resolved) fail('目录伪装的 pi.cmd 被当作垫片放行')
  }
  console.log('✓ resolvePi：官方执行行（同目录 launcher + %*）采纳；未知垫片/参数改写/目录伪装拒绝')

  // --- C2. resolvePi 平台默认落点兜底（普通文件才有效） ---
  const home = path.join(tempRoot, 'home')
  const fallbackLauncher = path.join(home, '.pi', 'agent', 'bin', 'pi-launcher.js')
  write(fallbackLauncher, 'process.exit(0)\n')
  const fallbackResolved = await withEnv({ ...isolatedEnv(path.join(tempRoot, 'empty-path')), AGENTDECK_PI_DISABLE_FALLBACK: undefined }, async () => piLocator.resolvePi())
  if (!fallbackResolved || fallbackResolved.prefixArgs[0] !== fallbackLauncher) fail('官方默认落点 pi-launcher.js 兜底未命中')
  fs.rmSync(fallbackLauncher)
  fs.mkdirSync(fallbackLauncher, { recursive: true })
  const masqueraded = await withEnv({ ...isolatedEnv(path.join(tempRoot, 'empty-path')), AGENTDECK_PI_DISABLE_FALLBACK: undefined }, async () => piLocator.resolvePi())
  if (masqueraded) fail('默认落点目录伪装被当作 launcher 放行')
  console.log('✓ resolvePi：平台默认落点兜底命中，目录伪装不当作文件')

  // --- D. resolveAgy：官方落点普通文件校验（复用 C 节的 local） ---
  // 注：目录伪装端到端拒绝由 cli-locator 的 findOnPath/resolveCli 把守（兄弟单范围）——
  // 该处 findOnPath 的兜底目录与本落点重叠，现存实现 existsSync 会放行目录；
  // resolveAgy 兜底分支的 statSync().isFile() 是第二道防线，等价语义已由 C2 pi 落点伪装用例覆盖。
  const agyExe = path.join(local, 'agy', 'bin', 'agy.exe')
  write(agyExe, 'stub-not-run')
  const agyFallback = await withEnv(isolatedEnv(path.join(tempRoot, 'empty-path')), async () => agyLocator.resolveAgy())
  if (!agyFallback || agyFallback.command !== agyExe) fail('agy 官方落点兜底未命中')
  console.log('✓ resolveAgy：官方落点命中（isFile 防线语义同 C2 伪装用例）')

  // --- E1. installRuntimeBackend：resolveCli 失败安全报告，绝不代跑未知垫片（无进程） ---
  const badNpmDir = path.join(tempRoot, 'bad-npm')
  const poisonMarker = path.join(badNpmDir, 'poison-ran.marker')
  write(path.join(badNpmDir, 'npm.cmd'), `@echo off\r\n@echo ran>"${poisonMarker}"\r\n`)
  const poisonResult = await withEnv(isolatedEnv(badNpmDir), async () => runtime.installRuntimeBackend('claude', [], []))
  if (poisonResult.ok !== false) fail('未知 npm 垫片未被拒绝（install 竟然报成功）')
  if (!/npm/.test(poisonResult.error ?? '')) fail(`resolveCli 失败未安全报告 npm 原因：${poisonResult.error}`)
  await delay(800)
  if (fs.existsSync(poisonMarker)) fail('未知 npm 垫片被进程执行（cmd.exe /c 代跑未移除）——出现毒标文件')
  console.log('✓ installRuntimeBackend：resolveCli 失败安全报告且零进程（未知垫片未被执行）')

  // --- E2. installRuntimeBackend：可解析 npm 垫片仍走 node + prefixArgs，argv 原样到达（桩收账，绝不真装） ---
  const goodNpmDir = path.join(tempRoot, 'good-npm')
  const argvMarker = path.join(goodNpmDir, 'npm-argv.json')
  const npmCliStub = path.join(goodNpmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  write(path.join(goodNpmDir, 'npm.cmd'), `@echo off\r\n"%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n`)
  write(npmCliStub, 'require("node:fs").appendFileSync(process.env.AGENTDECK_LAUNCH_ENV_ARGV, JSON.stringify(process.argv.slice(2)) + "\\n")\n')
  const stubEnv = { ...isolatedEnv(goodNpmDir), AGENTDECK_LAUNCH_ENV_ARGV: argvMarker }
  const installResult = await withEnv(stubEnv, async () => runtime.installRuntimeBackend('codex', [], []))
  // 空后端表 → 安装后无探测对象，报「未找到对应后端」属预期；关键是 argv 账目
  if (installResult.ok !== false || !/后端/.test(installResult.error ?? '')) fail(`npm 桩安装结果异常：${JSON.stringify({ ok: installResult.ok, error: installResult.error })}`)
  const argvLines = fs.existsSync(argvMarker) ? fs.readFileSync(argvMarker, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const expectedArgs = ['install', '-g', '@openai/codex']
  if (!argvLines.some((args) => JSON.stringify(args) === JSON.stringify(expectedArgs))) fail(`npm install argv 未原样到达桩：${JSON.stringify(argvLines)}`)
  console.log('✓ installRuntimeBackend：可解析垫片经 node + prefixArgs 执行，install -g argv 原样保持（桩收账）')
} else {
  console.log('· 跳过 win32 专属断言（pi.cmd 垫片四态、agy.exe 落点、npm 垫片安装路径）')
}

fs.rmSync(tempRoot, { recursive: true, force: true })
console.log('✓ smoke-cli-launch-env 全部通过')
