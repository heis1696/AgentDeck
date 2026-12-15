// worktree 建树超时连环根治的断言面（背景：8.2 万文件 Unity 仓，60s 固定超时只杀 git 父进程，
// checkout 孤儿继续持有 index.lock → 回放撞活锁拒单 → 回收残肢 → 重派 branch already exists）：
// ① 超时自适应：worktree add 按 ls-files 计数放大超时（60s 基线 + 每 1 万文件 +90s，封顶 30 分钟），每仓 TTL 缓存
// ①b 计数归一：子目录调用与根调用同值同键（repositoryRoot 归一后计数/缓存），消除子目录低估+低值缓存回退面
// ② 既存 worktree/branch 拒绝接管；超时现场无法归属时保留并具名报告
// ③ 进程树击杀：win32 taskkill /PID <pid> /T /F 参数断言级 + 真实孤儿 hook 对照（旧病可复现、树杀后不复发）
// ③c 树杀失败不阻塞：taskkill 非零退出且目标不死 → close/exit+二次 deadline 收口，限时返回不 pending
// ④ 回收原子性与可见：失败步骤重试一次，残留清单（分支名/注册路径）随结果上报并经
//    noteWorktreeCleanupFailure 落时间线；目录回收不回滚；启动清扫兜底能清「目录已删+注册/分支残留」
// ④b 已存在分支保持原样；本次超时清理分支失败则残留进入拒单和时间线
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-worktree-timeout-'))
const gitSource = path.join(root, 'src/main/git.ts')

// child_process 垫片包：只劫持「git worktree add」（伪装慢子进程，永不自行退出）与
// taskkill（记录参数、并回收对应假子进程）；其余 git 调用直通真实 child_process，
// 保证超时清理路径（worktree remove/prune/branch -D）在垫片包里仍然真实工作。
// globalThis.__cpShimTaskkill = 'nonzero' 时 taskkill 打桩为非零退出且不杀 victim
// （树杀失败形态：child close 永不来，调用方必须限时返回而非 pending）。
const cpShimPlugin = {
  name: 'cp-shim',
  setup(builder) {
    builder.onResolve({ filter: /^node:child_process$/ }, (args) => ({ path: 'cp-shim', namespace: 'cp-shim' }))
    builder.onLoad({ filter: /.*/, namespace: 'cp-shim' }, () => ({ loader: 'js', contents: `
      const real = require('child_process')
      const { EventEmitter } = require('events')
      const calls = { spawn: [] }
      globalThis.__cpShim = calls
      const fakes = new Map()
      const isWorktreeAdd = (file, args) => file === 'git' && args[0] === '-C' && args.includes('worktree') && args.includes('add')
      // posix 进程组击杀走 process.kill(-pid)，包一层让假子进程也能「被杀」；真实 pid 原样透传
      const realKill = process.kill.bind(process)
      process.kill = (pid, sig) => {
        const fake = fakes.get(Number(pid))
        if (fake) { fakes.delete(Number(pid)); if (!fake.__closed) { fake.__closed = true; setTimeout(() => fake.emit('close', null, 'SIGKILL'), 10) } return 0 }
        return realKill(pid, sig)
      }
      const shimSpawn = (file, args, opts) => {
        if (file === 'taskkill') {
          calls.spawn.push([file, args])
          const killer = new EventEmitter()
          killer.pid = 999_999
          setImmediate(() => {
            if (globalThis.__cpShimTaskkill !== 'nonzero') {
              const victim = fakes.get(Number(args[1]))
              if (victim) {
                fakes.delete(Number(args[1]))
                if (!victim.__closed) { victim.__closed = true; setTimeout(() => victim.emit('close', null, 'SIGTERM'), 10) }
              }
            }
            // 非零退出也算通道完成；nonzero 模式 victim 不死（close 永不来）
            killer.emit('close', globalThis.__cpShimTaskkill === 'nonzero' ? 128 : 0)
          })
          return killer
        }
        if (isWorktreeAdd(file, args)) {
          if (globalThis.__cpShimCheckoutOnAdd) {
            real.execFileSync(file, args, { stdio: 'ignore' })
            globalThis.__cpShimAfterAdd?.()
          }
          const slow = new EventEmitter()
          slow.pid = 4242
          slow.stdout = new EventEmitter()
          slow.stderr = new EventEmitter()
          slow.stdout.setEncoding = () => {}
          slow.stderr.setEncoding = () => {}
          fakes.set(slow.pid, slow)
          if (typeof globalThis.__cpShimOnWorktreeAdd === 'function') {
            globalThis.__cpShimOnWorktreeAdd(slow, { args, opts })
          }
          return slow
        }
        return real.spawn(file, args, opts)
      }
      module.exports = { ...real, spawn: shimSpawn }
    ` }))
  }
}

const load = async (file, name, plugins = []) => {
  const outfile = path.join(temp, name + '.cjs')
  await build({ entryPoints: [path.join(root, file)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins, external: plugins.length ? ['child_process', 'node:child_process'] : [], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [git, gitShim, { TaskStore }] = await Promise.all([
  load('src/main/git.ts', 'git-clean'),
  load('src/main/git.ts', 'git-shim', [cpShimPlugin]),
  load('src/main/store.ts', 'store')
])

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const makeRepo = (name) => {
  const dir = path.join(temp, name, 'repo')
  fs.mkdirSync(dir, { recursive: true })
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'smoke@example.com')
  g('config', 'user.name', 'AgentDeck Smoke')
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n')
  g('add', '.')
  g('commit', '-qm', 'base')
  return { dir, g }
}

try {
  // ---- ① 超时自适应：规模档位 + 真实计数（已跟踪+可回放未跟踪）+ 每仓 TTL 缓存 ----
  assert.equal(git.worktreeAddTimeoutFor(0), 60_000, '小仓/计数失败档位维持 60s 基线')
  assert.equal(git.worktreeAddTimeoutFor(9_999), 60_000, '不足 1 万文件不加档')
  assert.equal(git.worktreeAddTimeoutFor(10_000), 150_000, '每 1 万文件 +90s')
  assert.equal(git.worktreeAddTimeoutFor(80_000), 780_000, '8 万文件 ≈ 13 分钟（9 分钟档位在磁盘争用下仍会被击穿成残尸）')
  assert.equal(git.worktreeAddTimeoutFor(10_000_000), 1_800_000, '上限封顶 30 分钟')
  const GiB = 1024 * 1024 * 1024
  assert.equal(git.worktreeAddTimeoutFor(104_203, Math.round(88.42 * GiB)), 1_800_000, '88.4 GiB 大二进制仓按体量升至 30 分钟基础档（不再停在 960s）')
  assert.equal(git.worktreeAddTimeoutFor(500, 20 * GiB), 460_000, '低文件数但 20 GiB 大仓同样按体量放大超时')
  assert.equal(git.worktreeAddTimeoutFor(104_203, 500 * 1024 * 1024), 960_000, '不足 1 GiB 仍由文件数档位主导')
  assert.ok(git.WORKTREE_FILE_COUNT_TTL_MS > 0 && git.WORKTREE_FILE_COUNT_TTL_MS <= 15 * 60_000, '计数缓存 TTL 有界')
  if (process.platform === 'win32') {
    assert.ok(git.gitPerfArgs(true).includes('core.fscache=true'), 'Windows 只读命令保留 core.fscache=true')
    assert.ok(git.gitPerfArgs(false).includes('core.fscache=false'), 'Windows 写命令显式关闭 core.fscache=false 规避并发 stat 负缓存 ENOENT')
  }

  const counted = makeRepo('counted')
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(counted.dir, `t${i}.txt`), 'x')
  counted.g('add', '.')
  counted.g('commit', '-qm', 'bulk')
  for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(counted.dir, `u${i}.txt`), 'x')
  assert.equal(await git.estimateWorktreeFileCount(counted.dir), 13 + 7, 'ls-files 计数含已跟踪+未跟踪')

  git.clearWorktreeFileCountCache()
  const big = makeRepo('big')
  const bigResult = await git.createWorktree(big.dir, 'task_big_c1', 'main', 'task_big', undefined, { estimateFileCount: async () => 80_000 })
  assert.ok(bigResult, '大仓注入计数下照常建成（真实 add 远快于档位超时）')
  assert.equal(bigResult.addTimeoutMs, 780_000, 'createWorktree 大仓档位按规模放大')
  const cachedResult = await git.createWorktree(big.dir, 'task_big_c2', 'main', 'task_big', undefined, { estimateFileCount: async () => 0 })
  assert.equal(cachedResult.addTimeoutMs, 780_000, 'TTL 内复用每仓缓存计数（注入不同值也吃缓存）')
  git.clearWorktreeFileCountCache()
  const smallResult = await git.createWorktree(big.dir, 'task_big_c3', 'main', 'task_big', undefined, { estimateFileCount: async () => 0 })
  assert.equal(smallResult.addTimeoutMs, 60_000, '清缓存后小计数回到 60s 档')
  git.clearWorktreeFileCountCache()
  const tiny = makeRepo('tiny')
  const tinyResult = await git.createWorktree(tiny.dir, 'task_tiny_c1', 'main', 'task_tiny')
  assert.equal(tinyResult.addTimeoutMs, 60_000, '小仓真实计数维持 60s 档')
  console.log('  OK ① 超时自适应：档位/计数/TTL 缓存')

  // ---- ①b 计数归一：子目录调用与根调用同值同键（否则子目录低估 → 60s 基线撞大仓超时，
  //      低值还以根为键缓存 10 分钟，重派继续撞） ----
  const nested = makeRepo('nested')
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(nested.dir, `r${i}.txt`), 'x')
  fs.mkdirSync(path.join(nested.dir, 'deep'), { recursive: true })
  for (let i = 0; i < 12; i++) { fs.writeFileSync(path.join(nested.dir, 'deep', `d${i}.txt`), 'x') }
  nested.g('add', '.')
  nested.g('commit', '-qm', 'nested')
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(nested.dir, 'deep', `u${i}.txt`), 'x')
  const nestedRoot = nested.dir
  const nestedDeep = path.join(nested.dir, 'deep')
  assert.equal(await git.estimateWorktreeFileCount(nestedRoot), 23 + 5, '根调用计数 = 已跟踪 23（含夹具 base.txt）+ 未跟踪 5')
  assert.equal(await git.estimateWorktreeFileCount(nestedDeep), 28, '子目录调用归一到仓库根，与根调用同值（旧路径只数到 17）')
  git.clearWorktreeFileCountCache()
  const injectedKeys = []
  const subSeeded = await git.createWorktree(nestedDeep, 'task_nz_c1', 'main', 'task_nz', undefined, {
    estimateFileCount: async (key) => { injectedKeys.push(key); return 80_000 }
  })
  assert.equal(subSeeded.addTimeoutMs, 780_000, '子目录调用按整仓规模放大超时')
  assert.equal(subSeeded.fileCount, 80_000, '子目录调用带回归一后的整仓计数')
  assert.equal(injectedKeys.length, 1, '子目录调用注入估计器恰好一次')
  assert.equal(injectedKeys[0], path.resolve(nestedRoot), '缓存键 = 归一后的仓库根（非调用子目录）')
  let poisoned = false
  const rootCached = await git.createWorktree(nestedRoot, 'task_nz_c2', 'main', 'task_nz', undefined, {
    estimateFileCount: async () => { poisoned = true; return 0 }
  })
  assert.equal(poisoned, false, '根调用命中子目录调用播种的缓存（同键）')
  assert.equal(rootCached.addTimeoutMs, 780_000, '根调用复用整仓档位，不被子目录低值覆盖')
  if (process.platform === 'win32') {
    // ①b-别名 缓存键别名收口：同一仓库按别名写法（大小写差异）调用必须命中同一份缓存，
    // 绝不按别名写法重复计数、重复播种（①c 检出并行化见下节）
    const aliasRoot = nestedRoot[0] === nestedRoot[0].toLowerCase()
      ? nestedRoot[0].toUpperCase() + nestedRoot.slice(1)
      : nestedRoot[0].toLowerCase() + nestedRoot.slice(1)
    assert.notEqual(aliasRoot, nestedRoot, '前置：仓库别名写法与真实写法不同')
    assert.equal(aliasRoot.toLowerCase(), nestedRoot.toLowerCase(), '前置：别名写法仅大小写不同')
    let aliasPoisoned = false
    const aliasCached = await git.createWorktree(aliasRoot, 'task_nz_c3', 'main', 'task_nz', undefined, {
      estimateFileCount: async () => { aliasPoisoned = true; return 0 }
    })
    assert.equal(aliasPoisoned, false, '别名写法调用命中真实写法播种的缓存（缓存键按别名折叠，不重复计数）')
    assert.equal(aliasCached.addTimeoutMs, 780_000, '别名写法调用复用整仓档位')
  }
  git.clearWorktreeFileCountCache()
  console.log('  OK ①b 计数归一：子目录与根同值同键，低值缓存回退面消除')

  // ---- ①c 检出并行化：checkout.workers 注入（env 覆盖/关闭；默认按 CPU 保守档） ----
  assert.deepEqual(git.checkoutWorkersArgs(64, { [git.WORKTREE_CHECKOUT_WORKERS_ENV]: '3' }), ['-c', 'checkout.workers=3'], 'env 显式覆盖 worker 数')
  assert.deepEqual(git.checkoutWorkersArgs(64, { [git.WORKTREE_CHECKOUT_WORKERS_ENV]: '0' }), [], 'env=0 关闭并行（保持 git 顺序检出）')
  assert.deepEqual(git.checkoutWorkersArgs(64, { [git.WORKTREE_CHECKOUT_WORKERS_ENV]: 'x' }), [], '非法 env 值按关闭处理')
  assert.deepEqual(git.checkoutWorkersArgs(64, { [git.WORKTREE_CHECKOUT_WORKERS_ENV]: '' }), [], '空 env 值按关闭处理（显式设置即以设置为准）')
  assert.deepEqual(git.checkoutWorkersArgs(64, {}), ['-c', 'checkout.workers=4'], '默认档位：大核机封顶 4')
  assert.deepEqual(git.checkoutWorkersArgs(8, {}), ['-c', 'checkout.workers=2'], '默认档位：8 核取 2')
  assert.deepEqual(git.checkoutWorkersArgs(4, {}), [], '默认档位：小核机不启用并行')
  console.log('  OK ①c 检出并行化：checkout.workers 注入与 AGENTDECK_CHECKOUT_WORKERS 开关')

  // ---- ② 既存树不接管：同名 worktree 与分支已存在时必须快拒绝且保持原样 ----
  const swallow = makeRepo('swallow')
  const wtPath = path.join(swallow.dir, '.agentdeck-worktrees', 'task_sw_c1')
  fs.mkdirSync(path.dirname(wtPath), { recursive: true })
  swallow.g('worktree', 'add', '-b', 'agentdeck/task_sw_c1', wtPath, 'main')
  let swallowError = ''
  const refused = await gitShim.createWorktree(swallow.dir, 'task_sw_c1', 'main', 'task_sw', (m) => { swallowError = m }, { addTimeoutMs: 400 })
  assert.equal(refused, null, '既存 worktree 不得被误认为本次超时残肢')
  assert.ok(/已存在/.test(swallowError), `失败原因说明既存资产冲突：${swallowError}`)
  assert.ok(fs.existsSync(wtPath), '拒绝接管后既存 worktree 目录保持不变')
  assert.equal(swallow.g('rev-parse', '--verify', 'agentdeck/task_sw_c1'), swallow.g('rev-parse', 'main'), '拒绝接管后既存分支保持原 tip')
  console.log('  OK ② 既存 worktree 与分支不被超时清理路径接管或删除')

  const newCheckout = makeRepo('new-checkout')
  const newCheckoutPath = path.join(newCheckout.dir, '.agentdeck-worktrees', 'task_new_c1')
  let timedOutError = ''
  globalThis.__cpShimCheckoutOnAdd = true
  try {
    const timedOut = await gitShim.createWorktree(newCheckout.dir, 'task_new_c1', 'main', 'task_new', (message) => { timedOutError = message }, { addTimeoutMs: 400 })
    assert.equal(timedOut, null, '本次 checkout 虽已就绪但 add 超时仍不得误报成功')
  } finally {
    globalThis.__cpShimCheckoutOnAdd = false
  }
  assert.match(timedOutError, /超时/, '本次 checkout 超时应明确报告失败')
  assert.match(timedOutError, /归属无法核验，现场保留/, '归属无法核验时明确报告保留现场')
  assert.ok(fs.existsSync(newCheckoutPath), '超时后不擅自回收可能被外部持有的目录')
  assert.equal(newCheckout.g('rev-parse', '--verify', 'agentdeck/task_new_c1'), newCheckout.g('rev-parse', 'main'), '超时后不删除可能由并发方创建的分支')
  assert.ok(!fs.existsSync(path.join(newCheckout.dir, '.agentdeck-worktrees', '.metadata', 'task_new_c1.json')), '失败 add 不为残留 worktree 伪造归属元数据')

  // ---- ③ 进程树击杀 ----
  // ③a win32 taskkill 命令构造（参数断言级）
  gitShim.clearWorktreeFileCountCache?.()
  const killArgs = makeRepo('killargs')
  const slow = await gitShim.runGit(killArgs.dir, ['worktree', 'add', '-b', 'agentdeck/slow', path.join(temp, 'never-created')], 250, undefined, true)
  assert.equal(slow.timedOut, true, '树杀通道超时带显式标记')
  const taskkill = globalThis.__cpShim.spawn.find(([file]) => file === 'taskkill')
  assert.ok(taskkill, '超时后发起 taskkill')
  assert.deepEqual(taskkill[1], ['/pid', '4242', '/T', '/F'], `taskkill 整树强杀参数：${JSON.stringify(taskkill?.[1])}`)
  console.log('  OK ③a taskkill /PID <pid> /T /F 命令构造正确')

  // ③b 真实孤儿对照：post-checkout 钩子 sleep+touch——旧路径（只杀父进程）标记必现，
  // 树杀路径（taskkill /T 连钩子子进程一起带走）标记绝不出现
  const orphan = makeRepo('orphan')
  orphan.g('branch', 'side')
  fs.writeFileSync(path.join(orphan.dir, 'second.txt'), '2\n')
  orphan.g('add', '.')
  orphan.g('commit', '-qm', 'second')
  const hookPath = path.join(orphan.dir, '.git', 'hooks', 'post-checkout')
  fs.writeFileSync(hookPath, '#!/bin/sh\nsleep 6\ntouch orphan-marker.txt\n')
  fs.chmodSync(hookPath, 0o755)
  const markerPath = path.join(orphan.dir, 'orphan-marker.txt')
  const control = await git.runGit(orphan.dir, ['checkout', 'side'], 1200)
  assert.equal(control.timedOut, true, 'execFile 路径超时也带 killed/SIGTERM 特征')
  await wait(8000)
  assert.ok(fs.existsSync(markerPath), '对照组：旧行为只杀 git 父进程，钩子孤儿确实存活（旧病可复现）')
  fs.rmSync(markerPath)
  const killed = await git.runGit(orphan.dir, ['checkout', 'main'], 1200, undefined, true)
  assert.equal(killed.timedOut, true, '树杀通道真实超时')
  await wait(8000)
  assert.ok(!fs.existsSync(markerPath), '树杀后钩子孤儿已清（标记未出现）——孤儿 checkout 持锁的根因就此封死')
  console.log('  OK ③b 真实进程树击杀：孤儿 hook 对照组复现旧病，树杀组无孤儿')

  // ③c 树杀失败不阻塞：taskkill 非零退出且 victim 不死（close 永不来）→ 命令限时返回不 pending
  //（旧路径只依赖 child close，树杀失败 = 整条派单链挂死在永不触发的 close 上）
  globalThis.__cpShimTaskkill = 'nonzero'
  gitShim.clearWorktreeFileCountCache?.()
  const sticky = makeRepo('sticky')
  const pendStart = Date.now()
  const pendRace = await Promise.race([
    gitShim.runGit(sticky.dir, ['worktree', 'add', '-b', 'agentdeck/sticky', path.join(temp, 'never-created-2')], 300, undefined, true),
    wait(8000).then(() => null)
  ])
  const pendElapsed = Date.now() - pendStart
  assert.ok(pendRace, `taskkill 非零退出且目标不死时命令限时返回（${pendElapsed}ms 内未 pending）`)
  assert.equal(pendRace.timedOut, true, '树杀失败路径仍带超时判败标记')
  assert.ok(pendElapsed < 8000, `返回有界（实际 ${pendElapsed}ms，deadline+宽限 ≈ 3.5s 内）`)
  globalThis.__cpShimTaskkill = ''
  console.log('  OK ③c 树杀失败不阻塞：taskkill 非零退出 → close/exit+deadline 收口，限时返回')

  // ---- ④ 回收原子性与可见：分支删除失败 → 重试一次 → 残留清单上报 → 时间线落盘；目录回收不回滚 ----
  const store = new TaskStore(path.join(temp, 'store-data'))
  const form2 = makeRepo('form2')
  const created2 = await git.createWorktree(form2.dir, 'task_f2_c1', 'main', 'task_f2')
  assert.ok(created2, '兜底形态夹具 worktree 建成')
  const refLock = path.join(form2.dir, '.git', 'refs', 'heads', 'agentdeck', 'task_f2_c1.lock')
  fs.mkdirSync(path.dirname(refLock), { recursive: true })
  fs.writeFileSync(refLock, '')
  const partial = await git.reclaimWorktree(created2.path, { deleteBranch: true })
  assert.equal(partial.ok, false, '部分成功不再按成功上报')
  assert.equal(partial.status, 'retained', '部分成功状态 retained（分支残留待兜底）')
  assert.ok(partial.residue?.some((r) => r.includes('agentdeck/task_f2_c1')), `残留清单含分支名：${JSON.stringify(partial.residue)}`)
  assert.ok(!fs.existsSync(created2.path), '目录回收不回滚')
  assert.ok(form2.g('rev-parse', '--verify', '--quiet', 'agentdeck/task_f2_c1') !== '', '分支确实残留（锁住 refs 模拟删除失败）')

  // 生产链路：pruneWorktrees 把部分成功映射进 failed → noteWorktreeCleanupFailure 落时间线（含分支名）
  const sweepLocked = await git.pruneWorktrees(form2.dir, () => false, { maxAgeMs: 0, claimWorktree: () => ({ release() {} }) })
  assert.equal(sweepLocked.removed.length, 0, '分支删除仍失败时不假报成功')
  assert.equal(sweepLocked.failed.length, 1, '部分成功进 failed（触发时间线接线）')
  assert.ok(sweepLocked.failed[0].reason.includes('agentdeck/task_f2_c1'), `failed 原因含残留分支名：${sweepLocked.failed[0].reason}`)
  const owner = store.create({ title: 'owner', prompt: 'p', workdir: form2.dir, backend: 'fake', agentId: 'lead' })
  store.noteWorktreeCleanupFailure(form2.dir, { name: sweepLocked.failed[0].name, reason: sweepLocked.failed[0].reason, ownerTaskId: owner.id })
  const events = store.readEvents(owner.id).map((e) => e.text ?? '').join('\n')
  assert.ok(events.includes('task_f2_c1') && events.includes('agentdeck/task_f2_c1'), '时间线事件落盘含残留目录名与分支名')

  // 注册已被此前 prune 移除，代际无法核验时保留分支并持续报告
  fs.rmSync(refLock)
  const sweep = await git.pruneWorktrees(form2.dir, () => false, { maxAgeMs: 0, claimWorktree: () => ({ release() {} }) })
  assert.equal(sweep.removed.length, 0, '注册不可验证时不按旧记录清理残留分支')
  assert.ok(sweep.failed.some((item) => item.name === 'task_f2_c1'), '注册不可验证时继续报告旧记录')
  assert.ok(!fs.existsSync(path.join(form2.dir, '.git', 'worktrees', 'task_f2_c1')), '注册残留已 prune')
  assert.ok(form2.g('rev-parse', '--verify', '--quiet', 'agentdeck/task_f2_c1') !== '', '代际无法核验时保留分支')
  console.log('  OK ④ 回收部分失败：注册丢失后持续报告并保留未核验分支')

  // ---- ④b 既存分支受 refs 锁时拒绝接管；不得删分支或将其误报为本次残留 ----
  const form3 = makeRepo('form3')
  form3.g('branch', 'agentdeck/task_g3_c1', 'main')
  const originalG3Sha = form3.g('rev-parse', 'agentdeck/task_g3_c1')
  const refLockG3 = path.join(form3.dir, '.git', 'refs', 'heads', 'agentdeck', 'task_g3_c1.lock')
  fs.mkdirSync(path.dirname(refLockG3), { recursive: true })
  fs.writeFileSync(refLockG3, '')
  let g3Error = ''
  let cleanupReported = false
  const g3Refused = await gitShim.createWorktree(form3.dir, 'task_g3_c1', 'main', 'owner-g3', (m) => { g3Error = m }, {
    addTimeoutMs: 400,
    onCleanupResidue: () => { cleanupReported = true }
  })
  assert.equal(g3Refused, null, '既存分支冲突必须拒绝')
  assert.ok(/已存在/.test(g3Error), `拒绝原因说明既存资产冲突：${g3Error}`)
  assert.equal(cleanupReported, false, '既存分支不作为本次残留上报')
  assert.equal(form3.g('rev-parse', 'agentdeck/task_g3_c1'), originalG3Sha, 'refs 锁下既存分支 tip 仍保持原样')
  fs.rmSync(refLockG3)
  assert.ok(await git.deleteBranch(form3.dir, 'agentdeck/task_g3_c1'), '解锁后夹具分支可正常删除')
  console.log('  OK ④b refs 锁下的既存分支不被拒单清理路径删除或重置')

  const timedOutPartialRepo = makeRepo('partial-timeout')
  const partialOwner = store.create({ title: 'partial-timeout', prompt: 'p', workdir: timedOutPartialRepo.dir, backend: 'fake', agentId: 'lead' })
  const partialBranch = 'agentdeck/task_partial_c1'
  const partialLock = path.join(timedOutPartialRepo.dir, '.git', 'refs', 'heads', 'agentdeck', 'task_partial_c1.lock')
  let partialError = ''
  globalThis.__cpShimCheckoutOnAdd = true
  globalThis.__cpShimAfterAdd = () => {
    fs.mkdirSync(path.dirname(partialLock), { recursive: true })
    fs.writeFileSync(partialLock, '')
  }
  try {
    const partialResult = await gitShim.createWorktree(timedOutPartialRepo.dir, 'task_partial_c1', 'main', partialOwner.id, (message) => { partialError = message }, {
      addTimeoutMs: 400,
      onCleanupResidue: (failure) => store.noteWorktreeCleanupFailure(timedOutPartialRepo.dir, failure)
    })
    assert.equal(partialResult, null, '部分清理仍须按超时拒单')
  } finally {
    globalThis.__cpShimCheckoutOnAdd = false
    globalThis.__cpShimAfterAdd = undefined
  }
  assert.match(partialError, /归属无法核验，现场保留/, '归属不明时不得声称已清理')
  assert.ok(partialError.includes(partialBranch), '拒单说明包括残留分支')
  assert.ok(store.readEvents(partialOwner.id).some((event) => event.text?.includes(partialBranch)), '清理残留记录进 owner 时间线')
  fs.rmSync(partialLock)
  execFileSync('git', ['-C', timedOutPartialRepo.dir, 'worktree', 'remove', '--force', path.join(timedOutPartialRepo.dir, '.agentdeck-worktrees', 'task_partial_c1')])
  assert.ok(await git.deleteBranch(timedOutPartialRepo.dir, partialBranch), '解锁后残留分支可清理')

  const nestedResidueRepo = makeRepo('nested-residue')
  const nestedResidueOwner = store.create({ title: 'nested-residue', prompt: 'p', workdir: nestedResidueRepo.dir, backend: 'fake', agentId: 'lead' })
  const nestedParent = await git.createWorktree(nestedResidueRepo.dir, 'task_nested_parent_c1', 'main', nestedResidueOwner.id)
  assert.ok(nestedParent, '嵌套委派的父 worktree 创建成功')
  const nestedName = 'task_nested_registration_c1'
  const nestedBranch = `agentdeck/${nestedName}`
  const nestedPath = path.join(nestedResidueRepo.dir, '.agentdeck-worktrees', nestedName)
  const nestedRegistration = path.join(nestedResidueRepo.dir, '.git', 'worktrees', nestedName)
  let nestedAddError = ''
  let nestedResidueReason = ''
  const nestedFailedAdd = await git.createWorktree(nestedParent.path, nestedName, 'main', nestedResidueOwner.id, (message) => { nestedAddError = message }, {
    addTimeoutMs: 10_000,
    runAddForTest: async (run) => {
      const added = await run()
      assert.equal(added.ok, true, '嵌套 add 先成功建立用于残留盘点的 worktree')
      fs.rmSync(nestedPath, { recursive: true, force: true })
      execFileSync('git', ['-C', nestedParent.path, 'update-ref', '-d', `refs/heads/${nestedBranch}`])
      return { ...added, ok: false, stdout: '', stderr: 'injected nested post-add failure', code: 1, timedOut: false }
    },
    onCleanupResidue: (failure) => {
      nestedResidueReason = failure.reason
      store.noteWorktreeCleanupFailure(nestedResidueRepo.dir, failure)
    }
  })
  assert.equal(nestedFailedAdd, null, '嵌套 post-add 故障按失败拒单')
  assert.ok(nestedAddError.includes(nestedRegistration), `失败 add 盘点真实 common Git dir 注册：${nestedAddError}`)
  assert.ok(nestedResidueReason.includes(nestedRegistration), `失败现场报告仅注册残留：${nestedResidueReason}`)
  assert.ok(!nestedResidueReason.includes(nestedBranch), '不存在的分支不冒报为残留')
  assert.ok(!fs.existsSync(nestedPath) && !await git.branchExists(nestedResidueRepo.dir, nestedBranch), '嵌套残留确实没有目录与分支')
  assert.ok(fs.existsSync(nestedRegistration), '嵌套 Git common dir 注册仍在')
  assert.ok(store.readEvents(nestedResidueOwner.id).some((event) => event.text?.includes(nestedRegistration)), '嵌套失败 add 注册路径进入 owner 时间线')

  const nestedRestartSweep = await git.pruneWorktrees(nestedResidueRepo.dir, (ownerTaskId) => ownerTaskId === nestedResidueOwner.id, {
    maxAgeMs: 0,
    claimWorktree: () => ({ release() {} })
  })
  const nestedRestartFailure = nestedRestartSweep.failed.find((item) => item.name === nestedName)
  assert.ok(nestedRestartFailure?.reason.includes(nestedRegistration), `重启清扫盘点并提示无目录注册：${JSON.stringify(nestedRestartSweep)}`)
  assert.ok(!nestedRestartFailure.reason.includes(`分支 ${nestedBranch}`), '重启清扫不把注册 HEAD 中已删除的分支误报为残留')
  assert.ok(fs.existsSync(nestedRegistration) && !fs.existsSync(nestedPath), '重启清扫保留无 owner 元数据的注册现场')
  assert.ok(!await git.branchExists(nestedResidueRepo.dir, nestedBranch), '重启清扫不伪造或误删外部 branch')
  console.log('  OK ⑤ 嵌套失败 add 解析 common Git dir；注册-only 残留可见且不清外部资源')

  // ---- ⑥ 进度活性看门狗：活跃检出不误杀、停滞/封顶/无进展按期击杀、进度帧不淹没真实错误 ----
  const progRepo = makeRepo('progress-watch')
  // ⑥a 单调推进跨过基础超时并顺利完成（含 GIT_PROGRESS_DELAY=1 注入校验）
  {
    const seen = []
    let seenDelay = ''
    globalThis.__cpShimOnWorktreeAdd = (child, { opts }) => {
      seenDelay = opts?.env?.GIT_PROGRESS_DELAY ?? ''
      let step = 0
      const iv = setInterval(() => {
        if (child.__closed) { clearInterval(iv); return }
        step++
        child.stderr.emit('data', `Updating files:  ${step * 20}% (${step * 200}/1000)\r`)
        if (step >= 5) {
          clearInterval(iv)
          child.stderr.emit('data', 'Updating files: 100% (1000/1000), done.\n')
          child.__closed = true
          child.emit('close', 0, null)
        }
      }, 70)
    }
    try {
      const okRes = await gitShim.runGit(progRepo.dir, ['worktree', 'add', '-b', 'agentdeck/prog-ok', path.join(temp, 'prog-ok')], 180, undefined, true, {
        stallTimeoutMs: 260,
        maxTimeoutMs: 1500,
        onProgress: (p) => seen.push(p.percent)
      })
      assert.equal(okRes.ok, true, `活跃单调推进应跨过基础超时顺利完成：${okRes.stderr}`)
      assert.equal(okRes.timedOut, false)
      assert.equal(seenDelay, '1', '启用 progressWatch 自动注入 GIT_PROGRESS_DELAY=1')
      assert.deepEqual(seen, [20, 40, 60, 80, 100], '单调进度按序回调')
    } finally {
      globalThis.__cpShimOnWorktreeAdd = undefined
    }
  }
  // ⑥b 推进中途停滞 → 超过基础超时 + stallTimeoutMs 击杀，并携带最后进度诊断
  {
    globalThis.__cpShimOnWorktreeAdd = (child) => {
      setTimeout(() => {
        if (!child.__closed) child.stderr.emit('data', 'Updating files:  42% (420/1000)\r')
      }, 80)
    }
    try {
      const t0 = Date.now()
      const stalled = await gitShim.runGit(progRepo.dir, ['worktree', 'add', '-b', 'agentdeck/prog-stall', path.join(temp, 'prog-stall')], 160, undefined, true, {
        stallTimeoutMs: 220,
        maxTimeoutMs: 2000
      })
      const elapsed = Date.now() - t0
      assert.equal(stalled.ok, false)
      assert.equal(stalled.timedOut, true, '进度停滞必须判超时击杀')
      assert.equal(stalled.lastProgress?.percent, 42, '记录最后推进进度')
      assert.ok(stalled.stderr.includes('42%') && stalled.stderr.includes('420/1000'), `超时诊断含停滞进度：${stalled.stderr}`)
      assert.ok(elapsed < 1200, `停滞应在 stall 窗口内收口（实际 ${elapsed}ms）`)
    } finally {
      globalThis.__cpShimOnWorktreeAdd = undefined
    }
  }
  // ⑥c 无限推进触及绝对硬封顶 maxTimeoutMs → 强制击杀
  {
    let iv
    globalThis.__cpShimOnWorktreeAdd = (child) => {
      let n = 0
      iv = setInterval(() => {
        if (child.__closed) { clearInterval(iv); return }
        n++
        child.stderr.emit('data', `Updating files:  ${Math.min(99, n)}% (${n}/100000)\r`)
      }, 45)
    }
    try {
      const t0 = Date.now()
      const capped = await gitShim.runGit(progRepo.dir, ['worktree', 'add', '-b', 'agentdeck/prog-cap', path.join(temp, 'prog-cap')], 150, undefined, true, {
        stallTimeoutMs: 400,
        maxTimeoutMs: 360
      })
      const elapsed = Date.now() - t0
      assert.equal(capped.timedOut, true, '触及 maxTimeoutMs 绝对上限必须击杀')
      assert.ok(elapsed < 1200, `硬封顶及时收口（实际 ${elapsed}ms）`)
    } finally {
      if (iv) clearInterval(iv)
      globalThis.__cpShimOnWorktreeAdd = undefined
    }
  }
  // ⑥d 重复刷相同进度（非单调推进）不得无限续期
  {
    let iv
    globalThis.__cpShimOnWorktreeAdd = (child) => {
      iv = setInterval(() => {
        if (child.__closed) { clearInterval(iv); return }
        child.stderr.emit('data', 'Updating files:  10% (100/1000)\r')
      }, 40)
    }
    try {
      const t0 = Date.now()
      const stuck = await gitShim.runGit(progRepo.dir, ['worktree', 'add', '-b', 'agentdeck/prog-stuck', path.join(temp, 'prog-stuck')], 160, undefined, true, {
        stallTimeoutMs: 180,
        maxTimeoutMs: 2000
      })
      const elapsed = Date.now() - t0
      assert.equal(stuck.timedOut, true, '相同进度重复输出不得无限续期')
      assert.ok(elapsed < 1000, `非单调进度在 stall 窗口内击杀（实际 ${elapsed}ms）`)
    } finally {
      if (iv) clearInterval(iv)
      globalThis.__cpShimOnWorktreeAdd = undefined
    }
  }
  // ⑥e 海量 \r 进度帧不淹没尾部真实错误
  {
    globalThis.__cpShimOnWorktreeAdd = (child) => {
      setImmediate(() => {
        let spam = 'Preparing worktree (new branch)\n'
        for (let i = 1; i <= 300; i++) spam += `Updating files:  ${Math.min(99, i % 100)}% (${i}/10000)\r`
        spam += 'fatal: unable to create file very/long/path: Filename too long\n'
        child.stderr.emit('data', spam)
        child.__closed = true
        child.emit('close', 128, null)
      })
    }
    try {
      const failed = await gitShim.runGit(progRepo.dir, ['worktree', 'add', '-b', 'agentdeck/prog-err', path.join(temp, 'prog-err')], 500, undefined, true, {
        stallTimeoutMs: 200,
        maxTimeoutMs: 1000
      })
      assert.equal(failed.ok, false)
      assert.equal(failed.timedOut, false)
      assert.ok(failed.stderr.includes('Filename too long'), `真实错误未被进度帧淹没：${failed.stderr}`)
      assert.ok(!failed.stderr.includes('Updating files:'), `纯进度帧已过滤，不污染错误摘录：${failed.stderr}`)
    } finally {
      globalThis.__cpShimOnWorktreeAdd = undefined
    }
  }
  console.log('  OK ⑥ 进度活性看门狗：活跃续期/停滞击杀/硬封顶/非单调防刷/错误不被进度帧淹没')

  console.log('\nWORKTREE TIMEOUT SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 })
}
