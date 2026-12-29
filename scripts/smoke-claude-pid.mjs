// Claude Code sessions/<pid>.json 进程证据离线冒烟：
// 零网络、零真实账号/配置、零真机 CLI，仅用临时夹具、假 CLI 与可注入探针覆盖：
// 1. 平台安全边界与单测：pidDomain、PID 复用（procStart vs OS 启动时间）、跨会话、上下文不匹配（cwd/kind/entrypoint）、
//    证据不足（缺 procStart/缺字段/畸形 JSON/OS 不可验）→ unknown、无注册文件、大文件/空文件、符号链接/目录联接拒随、真实进程探针。
// 2. 实际观测路径（Fake Claude CLI + BackgroundTaskObserver + MonitorManager + BackgroundTaskStore + TaskStore）：
//    - enforce + 合法注册文件：维持 liveness=alive，但绝不把主进程存活误认作子任务活动（照常 quiet→stalled）或完成/running（照常 capped ok=false, targetOutcome=unknown）；
//    - PID 复用 / 跨会话 / 错误域（不探本地 PID） / 未知证据 / 无注册文件：立即收敛为 liveness=unknown；
//    - 显式终态（task_notification + callback result）：不因注册文件仍忙而阻塞，正常完成并落盘；
//    - shadow 模式隔离：零 OS 探针、零定时器、零正式事件，业务行为完全一致；
//    - 观察协调器窄端口 BackgroundObserverPorts.claudeProcessProbe + 多任务单轮次探活合并。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-claude-pid-'))

const origEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  AGENTDECK_BG_QUIET_MS: process.env.AGENTDECK_BG_QUIET_MS,
  AGENTDECK_BG_STALE_CAP_MS: process.env.AGENTDECK_BG_STALE_CAP_MS,
  AGENTDECK_BG_WAIT_CAP_MS: process.env.AGENTDECK_BG_WAIT_CAP_MS,
  AGENTDECK_BG_QUERY_POLL_MS: process.env.AGENTDECK_BG_QUERY_POLL_MS,
  AGENTDECK_BG_KEEPALIVE_MS: process.env.AGENTDECK_BG_KEEPALIVE_MS,
  AGENTDECK_BG_DRAIN_GRACE_MS: process.env.AGENTDECK_BG_DRAIN_GRACE_MS
}

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}

const formatProcStartCtimeUtc = (unixSec) => {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const d = new Date(unixSec * 1000)
  const dayNum = String(d.getUTCDate()).padStart(2, ' ')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${dayNum} ${hh}:${mm}:${ss} ${d.getUTCFullYear()}`
}

const waitUntil = async (getter, timeoutMs = 6000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (getter()) return true
    await new Promise((r) => setTimeout(r, 15))
  }
  return false
}

const withBgEnv = async (vars, fn) => {
  const prev = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err && err.code === 'EPERM' }
}

const killQuietly = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

try {
  // 隔离环境变量与 PATH：排除任何真实 claude.exe / claude.cmd，只允许临时 bin 目录
  const isoHome = path.join(tmpRoot, 'isolated-home')
  const isoAppData = path.join(tmpRoot, 'isolated-appdata')
  const isoLocalAppData = path.join(tmpRoot, 'isolated-localappdata')
  fs.mkdirSync(isoHome, { recursive: true })
  fs.mkdirSync(isoAppData, { recursive: true })
  fs.mkdirSync(isoLocalAppData, { recursive: true })
  process.env.HOME = isoHome
  process.env.USERPROFILE = isoHome
  process.env.APPDATA = isoAppData
  process.env.LOCALAPPDATA = isoLocalAppData
  delete process.env.CLAUDE_CONFIG_DIR

  const cleanPathEntries = (origEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((dir) => {
      if (!dir) return false
      try {
        return !fs.existsSync(path.join(dir, 'claude.exe')) &&
          !fs.existsSync(path.join(dir, 'claude.cmd')) &&
          !fs.existsSync(path.join(dir, 'claude'))
      } catch {
        return true
      }
    })

  const fakeBinDir = path.join(tmpRoot, 'bin')
  const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-claude-pid')
  fs.mkdirSync(fakePkgDir, { recursive: true })
  process.env.PATH = `${fakeBinDir}${path.delimiter}${cleanPathEntries.join(path.delimiter)}`

  // 打包被测模块到临时目录（不污染仓库根或 out 共享命名空间）
  const bundleDir = path.join(tmpRoot, 'bundles')
  fs.mkdirSync(bundleDir, { recursive: true })
  const bundleMod = async (entryRel, outName) => {
    const out = path.join(bundleDir, outName)
    await build({
      entryPoints: [path.join(root, entryRel)],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron'],
      logLevel: 'silent'
    })
    return (await import(pathToFileURL(out).href)).default
  }

  const [
    platformMod,
    pidRegistryMod,
    claudeMod,
    observerMod,
    monitorMod,
    bgStoreMod,
    taskStoreMod
  ] = await Promise.all([
    bundleMod('src/main/platform/claude-process.ts', 'platform.cjs'),
    bundleMod('src/main/backends/claude/pid-registry.ts', 'pid-registry.cjs'),
    bundleMod('src/main/backends/claude.ts', 'claude.cjs'),
    bundleMod('src/main/execution/background-observer.ts', 'observer.cjs'),
    bundleMod('src/main/execution/monitor/index.ts', 'monitor.cjs'),
    bundleMod('src/main/background-task-store.ts', 'bg-store.cjs'),
    bundleMod('src/main/store.ts', 'task-store.cjs')
  ])

  const {
    currentPidDomain,
    parseUtcTimestampSec,
    probeClaudeProcess,
    resolveClaudeConfigHomes,
    safeReadClaudeSessionFile
  } = platformMod
  const { verifyClaudePidRegistry, createClaudePidObserver } = pidRegistryMod
  const { createClaudeBackend } = claudeMod
  const { BackgroundTaskObserver } = observerMod
  const { MonitorManager, createSystemMonitorClock } = monitorMod
  const { BackgroundTaskStore } = bgStoreMod
  const { TaskStore } = taskStoreMod

  // =========================================================================
  console.log('阶段 1：平台层与 Claude PID 注册表校验边界测试')
  // =========================================================================
  {
    const cfgHome = path.join(tmpRoot, 'unit-claude-home')
    const sessionsDir = path.join(cfgHome, 'sessions')
    const workdir = path.join(tmpRoot, 'unit-workdir')
    fs.mkdirSync(sessionsDir, { recursive: true })
    fs.mkdirSync(workdir, { recursive: true })

    const writeReg = (pid, payload) => {
      fs.writeFileSync(path.join(sessionsDir, `${pid}.json`), typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    }

    const baseSec = 1_798_550_000
    const basePid = 42424
    const baseSid = '11111111-2222-4333-8444-555555555555'
    const domain = currentPidDomain()

    // 1.1 UTC ctime 解析（含单位日期空格填充）与越界日期拒绝
    ok(parseUtcTimestampSec('Mon Jan  5 03:04:05 2026') === Math.floor(Date.UTC(2026, 0, 5, 3, 4, 5) / 1000), 'parseUtcTimestampSec 正确解析空格填充日期')
    ok(parseUtcTimestampSec('2026-12-29T10:00:00Z') === Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000), 'parseUtcTimestampSec 支持显式 Z 的 ISO UTC')
    ok(parseUtcTimestampSec('Sun Feb 30 12:00:00 2026') === undefined, 'parseUtcTimestampSec 拒绝越界日历 (Feb 30)')
    ok(parseUtcTimestampSec('2026-12-29T10:00:00') === undefined, 'parseUtcTimestampSec 拒绝无时区歧义时间')

    // 1.2 正常关联匹配（含容忍 ±2s）
    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec),
      cwd: workdir,
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      version: '2.1.318'
    })
    const resOk = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec + 2 })
    })
    ok(resOk.verdict === 'verified' && resOk.trusted === true && resOk.hostLiveness === 'alive' && resOk.registryStatus === 'busy', '合法注册文件与 ±2s 启动时间核验通过')
    ok(resOk.providerInstanceId === `claude:${basePid}:${baseSec}`, `providerInstanceId 包含 PID 与启动时间 (${resOk.providerInstanceId})`)

    // 1.3 PID 复用（±3s 超出容忍度 / 历史进程）
    const resReuse = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec + 3 })
    })
    ok(resReuse.verdict === 'pid-reused' && resReuse.trusted === false && resReuse.hostLiveness === 'dead', '启动时间偏差 >2s 准确判定为 pid-reused')

    // 1.4 进程已退出
    const resDead = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'dead' })
    })
    ok(resDead.verdict === 'process-dead' && resDead.trusted === false && resDead.hostLiveness === 'dead', '进程不存在准确判定为 process-dead')

    // 1.5 错误域（pidDomain 不符：绝不触发本机 PID 探针）
    let probedForeign = 0
    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain === 'win32' ? 'linux' : 'win32',
      procStart: formatProcStartCtimeUtc(baseSec)
    })
    const resWrongDomain = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => { probedForeign++; return { state: 'alive', startedAtSec: baseSec } }
    })
    ok(resWrongDomain.verdict === 'wrong-domain' && resWrongDomain.trusted === false && resWrongDomain.hostLiveness === 'unknown' && probedForeign === 0, '错误 pidDomain 立即拒认且不探本机 PID')

    // 1.6 跨会话 & 文件内 PID 不一致 & 占位 sessionId
    writeReg(basePid, {
      pid: basePid,
      sessionId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec)
    })
    const resCross = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resCross.verdict === 'cross-session' && resCross.trusted === false && resCross.hostLiveness === 'unknown', '跨会话 sessionId 不符拒认并置 unknown')

    writeReg(basePid, {
      pid: 99999,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec)
    })
    const resPidMismatch = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resPidMismatch.verdict === 'pid-mismatch' && resPidMismatch.trusted === false, '文件内 pid 与文件名/进程不一致拒认')

    const resPlaceholderSid = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: 'unknown_1798550000',
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resPlaceholderSid.verdict === 'unknown' && resPlaceholderSid.trusted === false, '占位 unknown_* sessionId 不得关联消费')

    // 1.7 运行上下文不匹配（cwd 偏差 / 相对路径 cwd / daemon / claude-desktop）
    const otherDir = path.join(tmpRoot, 'other-workdir')
    fs.mkdirSync(otherDir, { recursive: true })
    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec),
      cwd: otherDir
    })
    const resBadCwd = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resBadCwd.verdict === 'context-mismatch' && resBadCwd.trusted === false && resBadCwd.hostLiveness === 'unknown', '工作目录 cwd 不匹配拒认为 context-mismatch')

    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec),
      cwd: '.'
    })
    const resRelCwd = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resRelCwd.verdict === 'context-mismatch' && resRelCwd.trusted === false, '拒绝相对路径 cwd 绕过匹配')

    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec),
      entrypoint: 'claude-desktop'
    })
    const resDesktop = await verifyClaudePidRegistry({
      pid: basePid,
      sessionId: baseSid,
      workdir,
      active: true,
      configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resDesktop.verdict === 'context-mismatch' && resDesktop.trusted === false, 'claude-desktop 上下文不得冒充当前 CLI 会话')

    // 1.8 未知证据：缺 procStart / 缺 pidDomain / OS 无启动时间 / 畸形 JSON / 非活跃
    writeReg(basePid, { pid: basePid, sessionId: baseSid, pidDomain: domain })
    const resNoStart = await verifyClaudePidRegistry({
      pid: basePid, sessionId: baseSid, workdir, active: true, configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resNoStart.verdict === 'unknown' && resNoStart.hostLiveness === 'unknown', '缺失 procStart 视为 unknown，不盲信存活')

    writeReg(basePid, { pid: basePid, sessionId: baseSid, procStart: formatProcStartCtimeUtc(baseSec) })
    const resNoDomain = await verifyClaudePidRegistry({
      pid: basePid, sessionId: baseSid, workdir, active: true, configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resNoDomain.verdict === 'unknown' && resNoDomain.hostLiveness === 'unknown', '缺失 pidDomain 视为 unknown')

    writeReg(basePid, { pid: basePid, sessionId: baseSid, pidDomain: domain, procStart: formatProcStartCtimeUtc(baseSec) })
    const resNoOsStart = await verifyClaudePidRegistry({
      pid: basePid, sessionId: baseSid, workdir, active: true, configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive' })
    })
    ok(resNoOsStart.verdict === 'unknown' && resNoOsStart.hostLiveness === 'unknown', 'OS 探针未返回可信启动时间时降级为 unknown')

    writeReg(basePid, '{broken json')
    const resBadJson = await verifyClaudePidRegistry({
      pid: basePid, sessionId: baseSid, workdir, active: true, configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resBadJson.verdict === 'unknown' && resBadJson.hostLiveness === 'unknown', '畸形 JSON 安全降级为 unknown')

    // 1.9 无注册文件（即使存在同 sessionId 的其他 PID 文件也不能串进程）
    writeReg(77777, { pid: 77777, sessionId: baseSid, pidDomain: domain, procStart: formatProcStartCtimeUtc(baseSec) })
    const resMissing = await verifyClaudePidRegistry({
      pid: 88888, sessionId: baseSid, workdir, active: true, configHomes: [cfgHome],
      processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
    })
    ok(resMissing.verdict === 'missing' && resMissing.trusted === false && resMissing.hostLiveness === 'unknown', '无当前 PID 注册文件返回 missing（不跨 PID 错用 77777.json）')

    // 1.10 有界读取与可疑链接拒随
    const hugePid = 55555
    writeReg(hugePid, 'x'.repeat(70 * 1024))
    const readHuge = safeReadClaudeSessionFile(cfgHome, hugePid)
    ok(readHuge.kind === 'unreadable' && readHuge.reason === 'oversized-registry-file', '超出 64 KiB 上限文件直接拒读')

    const emptyPid = 55556
    writeReg(emptyPid, '')
    const readEmpty = safeReadClaudeSessionFile(cfgHome, emptyPid)
    ok(readEmpty.kind === 'unreadable' && readEmpty.reason === 'empty-registry-file', '空注册文件安全拒读')

    // 符号链接 / Windows 目录联接拒随测试
    const linkHome = path.join(tmpRoot, 'link-claude-home')
    const externalTarget = path.join(tmpRoot, 'outside-secret')
    fs.mkdirSync(linkHome, { recursive: true })
    fs.mkdirSync(externalTarget, { recursive: true })
    fs.writeFileSync(path.join(externalTarget, '66666.json'), JSON.stringify({
      pid: 66666, sessionId: baseSid, pidDomain: domain, procStart: formatProcStartCtimeUtc(baseSec)
    }), 'utf8')
    let linkCreated = false
    try {
      fs.symlinkSync(externalTarget, path.join(linkHome, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir')
      linkCreated = true
    } catch {}
    if (linkCreated) {
      const resLink = await verifyClaudePidRegistry({
        pid: 66666, sessionId: baseSid, workdir, active: true, configHomes: [linkHome],
        processProbe: async () => ({ state: 'alive', startedAtSec: baseSec })
      })
      ok(resLink.verdict === 'suspicious-path' && resLink.trusted === false && resLink.hostLiveness === 'unknown', 'sessions 目录联接/符号链接被拒随（suspicious-path）')
    }

    // 1.11 环境变量隔离解析（绝不回落到真实账号路径）
    const envHomes = resolveClaudeConfigHomes({ ...process.env, CLAUDE_CONFIG_DIR: cfgHome })
    ok(envHomes.length === 1 && envHomes[0] === path.resolve(cfgHome), 'CLAUDE_CONFIG_DIR 覆盖隔离解析正确')
    const relEnvHomes = resolveClaudeConfigHomes({ ...process.env, CLAUDE_CONFIG_DIR: 'relative/path' })
    ok(relEnvHomes.length === 0, '拒绝相对 CLAUDE_CONFIG_DIR')

    // 1.12 真实 OS probeClaudeProcess 冒烟（当前进程 + 已退出子进程 + 非法 PID）
    const selfProbe = await probeClaudeProcess(process.pid)
    const nowSec = Math.floor(Date.now() / 1000)
    ok(
      selfProbe.state === 'alive' &&
      (selfProbe.startedAtSec === undefined || (selfProbe.startedAtSec >= nowSec - 86400 && selfProbe.startedAtSec <= nowSec + 5)),
      `真实 OS probeClaudeProcess 识别自身进程存活 (state=${selfProbe.state}, startedAtSec=${selfProbe.startedAtSec})`
    )
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true })
    const exitedPid = child.pid
    await new Promise((resolve) => child.once('exit', resolve))
    const deadProbe = await probeClaudeProcess(exitedPid)
    ok(deadProbe.state === 'dead', `真实 OS probeClaudeProcess 识别已退出子进程为 dead (pid=${exitedPid})`)
    ok((await probeClaudeProcess(0)).state === 'unknown' && (await probeClaudeProcess(-1)).state === 'unknown', '非法 PID 返回 unknown')

    // 1.13 多任务单轮次探活合并 + 同任务跨轮不复用旧缓存
    let probeCalls = 0
    writeReg(basePid, {
      pid: basePid,
      sessionId: baseSid,
      pidDomain: domain,
      procStart: formatProcStartCtimeUtc(baseSec),
      cwd: workdir
    })
    const observer = createClaudePidObserver(
      { getPid: () => basePid, getSessionId: () => baseSid, workdir, isActive: () => true },
      {
        configHomes: [cfgHome],
        processProbe: async () => { probeCalls++; return { state: 'alive', startedAtSec: baseSec } }
      }
    )
    const [p1, p2] = await Promise.all([observer.probe('bg-1'), observer.probe('bg-2')])
    ok(p1.verdict === 'verified' && p2.verdict === 'verified' && probeCalls === 1, `同轮多任务共享单次探活 (probeCalls=${probeCalls})`)
    await observer.probe('bg-1')
    ok(probeCalls === 2, `同任务新一轮再次探活不被旧批次缓存吞掉 (probeCalls=${probeCalls})`)
  }

  // =========================================================================
  console.log('阶段 2：假 Claude CLI + BackgroundTaskObserver + MonitorManager 实际观测路径')
  // =========================================================================
  const fakeClaudeScript = path.join(fakePkgDir, 'claude.js')
  fs.writeFileSync(fakeClaudeScript, [
    'const fs = require("node:fs")',
    'const path = require("node:path")',
    'const chunks = []',
    'process.stdin.setEncoding("utf8")',
    'process.stdin.on("data", (c) => chunks.push(c))',
    'process.stdin.on("end", () => {',
    '  const prompt = chunks.join("").trim()',
    '  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
    '  const mode = process.env.SMOKE_CLAUDE_MODE || "verified-cap"',
    '  const cfgDir = process.env.SMOKE_CLAUDE_CFG_DIR || ""',
    '  const sid = process.env.SMOKE_CLAUDE_SID || "11111111-2222-4333-8444-555555555555"',
    '  const pidFile = process.env.SMOKE_CLAUDE_PID_FILE || ""',
    '  if (pidFile) fs.writeFileSync(pidFile, String(process.pid), "utf8")',
    '  const regPath = cfgDir ? path.join(cfgDir, "sessions", process.pid + ".json") : ""',
    '  const writeRegistry = (payload) => {',
    '    if (!regPath) return',
    '    fs.mkdirSync(path.dirname(regPath), { recursive: true })',
    '    fs.writeFileSync(regPath, JSON.stringify(payload), "utf8")',
    '  }',
    '  const procStart = process.env.SMOKE_PROC_START || ""',
    '  const pidDomain = process.env.SMOKE_PID_DOMAIN || process.platform',
    '  if (mode !== "missing-reg") {',
    '    const rec = {',
    '      pid: mode === "pid-mismatch" ? process.pid + 100 : process.pid,',
    '      sessionId: mode === "cross-session" ? "99999999-2222-4333-8444-555555555555" : sid,',
    '      cwd: process.env.SMOKE_REG_CWD || process.cwd(),',
    '      kind: "interactive",',
    '      entrypoint: "cli",',
    '      status: "busy",',
    '      version: "2.1.318"',
    '    }',
    '    if (mode !== "missing-domain") rec.pidDomain = pidDomain',
    '    if (mode !== "missing-proc-start" && procStart) rec.procStart = procStart',
    '    writeRegistry(rec)',
    '  }',
    '  emit({ type: "system", subtype: "init", session_id: sid, claude_code_version: "2.1.318", model: "fake-claude" })',
    '  emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "STARTED_" + prompt }] } })',
    '  emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "cl-bg-1", task_type: "local_bash", description: "long job" }] })',
    '  emit({ type: "system", subtype: "task_started", task_id: "cl-bg-1", tool_use_id: "tu-1", description: "long job", is_backgrounded: true, task_type: "local_bash" })',
    '  emit({ type: "result", result: "STARTED", is_error: false, duration_ms: 25, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 2 } })',
    '  if (mode === "terminal-win") {',
    '    setTimeout(() => {',
    '      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] })',
    '      emit({ type: "system", subtype: "task_notification", task_id: "cl-bg-1", tool_use_id: "tu-1", status: "completed" })',
    '      emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "CALLBACK_COMPLETED" }] } })',
    '      emit({ type: "result", result: "CALLBACK_COMPLETED", is_error: false, duration_ms: 100, num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 20, output_tokens: 4 } })',
    '      try { if (regPath) fs.unlinkSync(regPath) } catch {}',
    '      process.exit(0)',
    '    }, Number(process.env.SMOKE_CALLBACK_DELAY_MS || "200"))',
    '    return',
    '  }',
    '  setTimeout(() => process.exit(0), 25000)',
    '})'
  ].join('\n'), 'utf8')

  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), '@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-claude-pid\\claude.js" %*\r\n', 'utf8')
  } else {
    fs.writeFileSync(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${fakeClaudeScript}" "$@"\n`, { mode: 0o755 })
  }

  const runObservedCase = async (name, cfg) => {
    const dir = path.join(tmpRoot, `case-${name}`)
    const cfgDir = path.join(dir, 'claude-home')
    const workdir = path.join(dir, 'repo')
    const pidFile = path.join(dir, 'cli.pid')
    fs.mkdirSync(cfgDir, { recursive: true })
    fs.mkdirSync(workdir, { recursive: true })

    const store = new TaskStore(dir, { recoverRunning: false })
    const bgStore = new BackgroundTaskStore(dir)
    const task = store.create({ title: name, prompt: name, workdir, backend: 'claude' })
    const claim = { taskId: task.id, runId: `run_${name}` }
    store.update(task.id, { status: 'running', runId: claim.runId })

    let schedules = 0
    const sysClock = createSystemMonitorClock()
    const spyClock = cfg.monitorMode === 'shadow'
      ? {
          monotonicNow: () => sysClock.monotonicNow(),
          wallNow: () => sysClock.wallNow(),
          schedule: (...args) => { schedules++; return sysClock.schedule(...args) }
        }
      : sysClock

    const mgr = new MonitorManager({
      clock: spyClock,
      hostInstanceId: `host-${name}`,
      mode: { default: cfg.monitorMode ?? 'enforce' }
    })
    const observer = new BackgroundTaskObserver({
      backgroundStore: bgStore,
      monitorManager: mgr,
      taskOf: (id) => store.get(id),
      isCurrentRun: (c) => c.runId === claim.runId,
      updateIf: (id, exp, patch) => store.updateIf(id, exp, patch),
      emitHostMonitorEvent: (id, ev, exp) => store.appendEvent(id, ev, exp),
      pushTask: () => {}
    })

    let probeCalls = 0
    const nowSec = Math.floor(Date.now() / 1000)
    const backend = createClaudeBackend({
      pidRegistry: {
        configHomes: [cfgDir],
        processProbe: async (pid) => {
          probeCalls++
          return cfg.osProbe ? cfg.osProbe(pid, nowSec) : { state: 'alive', startedAtSec: nowSec }
        }
      }
    })

    const turn = { seq: 1, id: `turn_${name}` }
    const events = []
    const waits = []
    const turnEnds = []
    let caught = null
    const envOverrides = {
      SMOKE_CLAUDE_MODE: cfg.cliMode,
      SMOKE_CLAUDE_CFG_DIR: cfgDir,
      SMOKE_CLAUDE_SID: cfg.sid ?? '11111111-2222-4333-8444-555555555555',
      SMOKE_CLAUDE_PID_FILE: pidFile,
      SMOKE_PROC_START: cfg.procStart ?? formatProcStartCtimeUtc(nowSec),
      SMOKE_PID_DOMAIN: cfg.pidDomain ?? process.platform,
      SMOKE_REG_CWD: cfg.regCwd ?? workdir,
      SMOKE_CALLBACK_DELAY_MS: String(cfg.callbackDelayMs ?? 200),
      AGENTDECK_BG_QUIET_MS: String(cfg.quietMs ?? 70),
      AGENTDECK_BG_STALE_CAP_MS: String(cfg.stallMs ?? 150),
      AGENTDECK_BG_WAIT_CAP_MS: String(cfg.totalMs ?? 320),
      AGENTDECK_BG_QUERY_POLL_MS: String(cfg.pollMs ?? 40),
      AGENTDECK_BG_KEEPALIVE_MS: '1000'
    }

    let session = null
    await withBgEnv(envOverrides, async () => {
      try {
        session = await backend.start({
          prompt: name,
          workdir,
          mode: 'yolo',
          turn,
          events: {
            onEvent: (e) => events.push(e),
            onSessionId: (sid) => { store.update(task.id, { sessionId: sid }) },
            onMonitorSignal: (sig) => observer.onMonitorSignal(task.id, sig, claim, turn),
            onBackgroundWait: (w) => {
              waits.push(w)
              observer.onAdapterBackgroundWait(task.id, w, claim, turn)
            },
            onBackgroundWaitStart: (req) => observer.onBackgroundWaitStart(task.id, req, claim, turn),
            onTurnEnd: (r) => {
              observer.onTurnEnd(task.id, claim)
              turnEnds.push(r)
            }
          }
        })
      } catch (err) {
        caught = err
      }
    })

    let cliPid = 0
    try { cliPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) } catch {}
    const survived = isPidAlive(cliPid)
    if (cfg.cleanupPid !== false) killQuietly(cliPid)

    const monEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor')
    const ledgerRec = bgStore.findByProviderTask('claude', task.id, claim.runId, 'cl-bg-1')
    await session?.close().catch(() => {})
    mgr.dispose('disposed')
    bgStore.dispose()

    return { taskId: task.id, store, events, waits, turnEnds, caught, monEvents, ledgerRec, probeCalls, schedules, cliPid, survived }
  }

  // 2.1 合法注册文件 + enforce → 主进程 alive 不伪造子任务活动（照常 stalled）或完成/running（照常 capped）
  {
    const r = await runObservedCase('verified-cap', { cliMode: 'verified-cap' })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    ok(r.probeCalls >= 1, `合法注册文件已实际触发 OS 探活 (probeCalls=${r.probeCalls})`)
    ok(r.turnEnds.length === 1 && r.turnEnds[0].ok === false && r.turnEnds[0].endReason === 'background-wait-capped', '合法注册文件绝不替代硬超时，仍以 capped(ok=false) 收尾')
    ok(Boolean(r.caught), 'capped 收尾正常抛出 endReason 错误')
    ok(r.survived, 'capped 走 detach() 绝不树杀仍跑的 Claude 进程')
    ok(r.waits.some((w) => w && w.progress === 'stalled'), '主进程存活绝不阻止或刷新 stalled 提醒')
    ok(endedEv?.data?.liveness === 'alive' && endedEv?.data?.targetOutcome === 'unknown', `capped 结束事件保持 liveness=alive 且 targetOutcome=unknown (actual=${endedEv?.data?.liveness}/${endedEv?.data?.targetOutcome})`)
    ok(!r.events.some((e) => e.kind === 'final'), 'capped 绝不把半截回复发成 final')
  }

  // 2.2 PID 复用 → 立即降级为 unknown（绝不误判 alive 或 dead）
  {
    const nowSec = Math.floor(Date.now() / 1000)
    const r = await runObservedCase('pid-reused', {
      cliMode: 'pid-reused',
      procStart: formatProcStartCtimeUtc(nowSec - 86_400),
      osProbe: () => ({ state: 'alive', startedAtSec: nowSec }),
      quietMs: 500,
      stallMs: 1000,
      totalMs: 220,
      pollMs: 35
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    const unknownChanged = r.monEvents.find((e) => e.data?.phase === 'changed' && e.data?.liveness === 'unknown')
    ok(r.probeCalls >= 1, 'PID 复用场景实际触发了注册表探活')
    ok(Boolean(unknownChanged), 'PID 复用立即发出 liveness=unknown 监测变化事件')
    ok(endedEv?.data?.liveness === 'unknown' && endedEv?.data?.targetOutcome === 'unknown', `PID 复用触顶保持 liveness=unknown / targetOutcome=unknown (${endedEv?.data?.liveness})`)
    ok(r.ledgerRec?.liveness === 'unknown', `持久化台账 liveness 收敛为 unknown (${r.ledgerRec?.liveness})`)
  }

  // 2.3 跨会话（sessionId 不符）→ unknown
  {
    const r = await runObservedCase('cross-session', {
      cliMode: 'cross-session',
      quietMs: 500,
      stallMs: 1000,
      totalMs: 200,
      pollMs: 35
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    ok(endedEv?.data?.liveness === 'unknown' && endedEv?.data?.targetOutcome === 'unknown', '跨会话注册文件拒认并立即落 unknown')
  }

  // 2.4 错误域（pidDomain 不符）→ unknown 且 OS 探针零调用
  {
    const r = await runObservedCase('wrong-domain', {
      cliMode: 'wrong-domain',
      pidDomain: process.platform === 'win32' ? 'linux' : 'win32',
      quietMs: 500,
      stallMs: 1000,
      totalMs: 200,
      pollMs: 35
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    ok(r.probeCalls === 0 && endedEv?.data?.liveness === 'unknown', `错误 pidDomain 绝不调本地 OS 探针 (probeCalls=${r.probeCalls}) 且落 unknown`)
  }

  // 2.5 未知证据（缺少 procStart）→ unknown
  {
    const r = await runObservedCase('missing-proc-start', {
      cliMode: 'missing-proc-start',
      quietMs: 500,
      stallMs: 1000,
      totalMs: 200,
      pollMs: 35
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    ok(endedEv?.data?.liveness === 'unknown', '缺少 procStart 视为证据不足并落 unknown')
  }

  // 2.6 无注册文件 → unknown
  {
    const r = await runObservedCase('missing-reg', {
      cliMode: 'missing-reg',
      quietMs: 500,
      stallMs: 1000,
      totalMs: 200,
      pollMs: 35
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
    ok(endedEv?.data?.liveness === 'unknown' && endedEv?.data?.targetOutcome === 'unknown', '无注册文件立即收敛为 unknown')
  }

  // 2.7 显式终态（task_notification + callback result）不被仍活着的注册文件阻塞
  {
    const r = await runObservedCase('terminal-win', {
      cliMode: 'terminal-win',
      callbackDelayMs: 220,
      quietMs: 80,
      stallMs: 140,
      totalMs: 2000,
      pollMs: 35,
      cleanupPid: false
    })
    const endedEv = r.monEvents.find((e) => e.data?.phase === 'ended')
    ok(r.probeCalls >= 1, '终态前确有探活确认注册文件存活')
    ok(r.turnEnds.length === 1 && r.turnEnds[0].ok === true && r.turnEnds[0].response === 'CALLBACK_COMPLETED', '显式终态仍按回调完成正常收口')
    ok(endedEv?.data?.targetOutcome === 'succeeded' && r.ledgerRec?.lastKnownStatus === 'completed', '台账与监测事件准确写入 completed/succeeded')
  }

  // 2.8 shadow 模式语义隔离：零探针、零定时器、零正式事件，不影响正常回调收尾
  {
    const r = await runObservedCase('shadow-isolation', {
      cliMode: 'terminal-win',
      monitorMode: 'shadow',
      callbackDelayMs: 180,
      quietMs: 40,
      stallMs: 90,
      totalMs: 500,
      pollMs: 30,
      cleanupPid: false
    })
    ok(r.probeCalls === 0, `shadow 模式严禁调用注册表探针 (probeCalls=${r.probeCalls})`)
    ok(r.schedules === 0, `shadow 模式严禁调度定时器 (schedules=${r.schedules})`)
    ok(r.monEvents.some((e) => e.data?.phase === 'ended' && e.data?.exit === 'settled'), 'M3 登记/终态事件保持既有语义')
    ok(!r.monEvents.some((e) => e.data?.phase === 'changed' && e.data?.progress === 'stalled'), 'shadow 模式严禁向正式日志写 stalled 裁决事件')
    ok(r.turnEnds.length === 1 && r.turnEnds[0].ok === true && r.turnEnds[0].response === 'CALLBACK_COMPLETED', 'shadow 模式业务结果不受影响')
  }

  // =========================================================================
  console.log('阶段 3：BackgroundTaskObserver 窄端口 claudeProcessProbe 直接验证')
  // =========================================================================
  {
    const dir = path.join(tmpRoot, 'observer-port')
    fs.mkdirSync(dir, { recursive: true })
    const store = new TaskStore(dir, { recoverRunning: false })
    const bgStore = new BackgroundTaskStore(dir)
    const task = store.create({ title: 'obs-port', prompt: 'go', workdir: dir, backend: 'claude' })
    const claim = { taskId: task.id, runId: 'run_obs_port' }
    const turn = { seq: 1, id: 'turn_obs_port' }
    store.update(task.id, { status: 'running', runId: claim.runId, sessionId: 'ses_obs_1' })

    let allowTrusted = true
    const observer = new BackgroundTaskObserver({
      backgroundStore: bgStore,
      monitorManager: new MonitorManager({ clock: createSystemMonitorClock(), hostInstanceId: 'obs-port', mode: { default: 'enforce' } }),
      taskOf: (id) => store.get(id),
      isCurrentRun: (c) => c.runId === claim.runId,
      updateIf: (id, exp, patch) => store.updateIf(id, exp, patch),
      emitHostMonitorEvent: (id, ev, exp) => store.appendEvent(id, ev, exp),
      pushTask: () => {},
      claudeProcessProbe: async () => allowTrusted
        ? { trusted: true, hostLiveness: 'alive', providerInstanceId: 'claude:9001:1798550000', reason: 'verified' }
        : { trusted: false, hostLiveness: 'dead', reason: 'pid-reused' }
    })

    const startedAt = Date.now()
    observer.onMonitorSignal(task.id, {
      type: 'background-task',
      observation: {
        event: 'registered',
        providerTaskId: 'bg-port-1',
        providerSessionId: 'ses_obs_1',
        kind: 'bash',
        label: 'port job',
        startedAt,
        lastActivityAt: startedAt,
        inTurn: false
      }
    }, claim, turn)

    let cappedDecision = null
    await withBgEnv({
      AGENTDECK_BG_QUIET_MS: '60',
      AGENTDECK_BG_STALE_CAP_MS: '120',
      AGENTDECK_BG_QUERY_POLL_MS: '35',
      AGENTDECK_BG_WAIT_CAP_MS: '220'
    }, async () => {
      const ctrl = observer.onBackgroundWaitStart(task.id, {
        since: startedAt,
        totalMs: 220,
        tasks: () => [{ taskId: 'bg-port-1', label: 'port job', kind: 'bash', startedAt, lastActivityAt: startedAt }],
        onCapped: (d) => { cappedDecision = d }
      }, claim, turn)
      await new Promise((r) => setTimeout(r, 80))
      const afterTrusted = bgStore.findByProviderTask('claude', task.id, claim.runId, 'bg-port-1')
      ok(afterTrusted?.liveness === 'alive', '窄端口探针核验通过保持 liveness=alive')
      allowTrusted = false
      await waitUntil(() => cappedDecision !== null, 2000)
      ctrl?.finish('released', 'disposed')
    })

    ok(cappedDecision?.liveness === 'unknown' && cappedDecision?.targetOutcome === 'unknown', `窄端口探针失效（pid-reused）后触顶落 liveness=unknown / targetOutcome=unknown (got ${cappedDecision?.liveness}/${cappedDecision?.targetOutcome})`)
    bgStore.dispose()
  }
} catch (err) {
  failures++
  console.error('✗ Claude PID 冒烟异常:', err instanceof Error ? err.stack : err)
} finally {
  process.env.PATH = origEnv.PATH
  for (const [key, val] of Object.entries(origEnv)) {
    if (key === 'PATH') continue
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

if (failures) {
  console.error(`\n❌ CLAUDE PID SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ CLAUDE PID SMOKE PASSED')
process.exit(0)
