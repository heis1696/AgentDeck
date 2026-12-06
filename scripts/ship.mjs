#!/usr/bin/env node
/**
 * scripts/ship.mjs — 一键发布流水线：版本号升级（可选）→ 构建 → 签名 feed → 部署到服务器 → git 提交推送
 *
 * 封装现有脚本编排（不重复实现）：
 *   1. scripts/release-hot.mjs   —— electron-vite build + electron-builder（仅 --with-shell 时）+ 签名 + 自检
 *   2. scripts/deploy-feed.mjs   —— scp 上传 dist/feed → 服务器 + nginx reload
 *   3. git add -A + commit + push origin main（当前分支）
 *
 * 签名密钥自动发现：HOT_SIGNING_KEY / HOT_SIGNING_KEY_PATH 未设时，取
 * ~/.agentdeck/hot-keys/ 下最新修改的 *.pem，keyId 取文件名（与 gen-hot-key.mjs 命名约定一致）。
 *
 * 用法：
 *   npm run ship -- --bump patch --note "修复xx"            # bugfix/微调：升 0.Y.(Z+1)，仅发 renderer+payload（~15MB）
 *   npm run ship -- --bump minor --note "新功能xx"          # 新功能/大改版：升 0.(Y+1).0，默认发 hot
 *   npm run ship -- --bump minor --with-shell --note "xx"  # 改了 Electron/原生/bootstrap 时随同重发 331MB 壳基座
 *   可选参数：--version <x.y.z> | --seq <N> | --channel <hot|both|renderer|payload|shell> | --skip-deploy | --skip-git
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const has = (name) => args.includes(`--${name}`)
const take = (name) => {
  const prefix = `--${name}=`
  const eq = args.find((a) => a.startsWith(prefix))
  if (eq !== undefined) return eq.slice(prefix.length)
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const note = take('note')

function bumpSemver(current, mode) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(current).trim())
  if (!m) {
    console.error(`[ship][FAIL] 当前版本号无法解析为 X.Y.Z 形式: ${current}`)
    process.exit(1)
  }
  const maj = Number(m[1])
  const min = Number(m[2])
  const pat = Number(m[3])
  if (mode === 'patch') return `${maj}.${min}.${pat + 1}`
  if (mode === 'minor') return `${maj}.${min + 1}.0`
  if (mode === 'major') return `${maj + 1}.0.0`
  console.error(`[ship][FAIL] --bump 只能是 patch | minor | major，收到: ${mode}`)
  process.exit(1)
}

function writePackageVersion(currentVersion, nextVersion) {
  const pkgPath = path.join(root, 'package.json')
  const pkgRaw = fs.readFileSync(pkgPath, 'utf8')
  const nextPkgRaw = pkgRaw.replace(
    /^(\s*"version"\s*:\s*")[^"]+(")/m,
    `$1${nextVersion}$2`
  )
  if (nextPkgRaw === pkgRaw && currentVersion !== nextVersion) {
    console.error('[ship][FAIL] 无法更新 package.json 中的 "version" 字段')
    process.exit(1)
  }
  fs.writeFileSync(pkgPath, nextPkgRaw)

  const lockPath = path.join(root, 'package-lock.json')
  if (fs.existsSync(lockPath)) {
    const lockRaw = fs.readFileSync(lockPath, 'utf8')
    let count = 0
    const nextLockRaw = lockRaw.replace(
      /^(\s*"version"\s*:\s*")[^"]+(")/gm,
      (full, prefix, suffix) => (++count <= 2 ? `${prefix}${nextVersion}${suffix}` : full)
    )
    if (nextLockRaw !== lockRaw) fs.writeFileSync(lockPath, nextLockRaw)
  }
}

const run = (label, cmd, cmdArgs, opts = {}) => {
  console.log(`\n[ship] ${label}: ${cmd} ${cmdArgs.join(' ')}`)
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', shell: opts.shell ?? false, env: { ...process.env, ...opts.env } })
  if (r.status !== 0) {
    console.error(`[ship][FAIL] ${label} 失败（退出码 ${r.status}）— 流水线中止`)
    process.exit(r.status ?? 1)
  }
}

// ---------- 版本号升级（可选 --bump / --version） ----------
const bumpMode = take('bump')
const explicitVersion = take('version')
if (bumpMode && explicitVersion) {
  console.error('[ship][FAIL] --bump 与 --version 不能同时指定')
  process.exit(1)
}
const currentPkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
let pkgVersion = currentPkgVersion
if (bumpMode || explicitVersion) {
  const nextVersion = explicitVersion ? String(explicitVersion).trim() : bumpSemver(currentPkgVersion, bumpMode)
  if (!/^\d+\.\d+\.\d+$/.test(nextVersion)) {
    console.error(`[ship][FAIL] 目标版本号必须是 X.Y.Z 格式，收到: ${nextVersion}`)
    process.exit(1)
  }
  if (nextVersion !== currentPkgVersion) {
    writePackageVersion(currentPkgVersion, nextVersion)
    pkgVersion = nextVersion
    console.log(`[ship] 版本号已更新: ${currentPkgVersion} -> ${pkgVersion}`)
  }
}

// ---------- 签名密钥发现 ----------
function discoverSigningKey() {
  if (process.env.HOT_SIGNING_KEY || process.env.HOT_SIGNING_KEY_PATH) return { env: {}, keyId: take('key-id') }
  const dir = path.join(os.homedir(), '.agentdeck', 'hot-keys')
  if (!fs.existsSync(dir)) return null
  const pems = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.pem'))
    .map((n) => ({ file: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  if (pems.length === 0) return null
  const keyId = take('key-id') || path.basename(pems[0].file).replace(/\.pem$/, '')
  return { env: { HOT_SIGNING_KEY_PATH: pems[0].file }, keyId }
}

const key = discoverSigningKey()
if (!key) {
  console.error('[ship][FAIL] 未找到签名私钥：先运行 node scripts/gen-hot-key.mjs 生成（或设 HOT_SIGNING_KEY_PATH）')
  process.exit(1)
}
console.log(`[ship] 签名密钥: ${path.basename(process.env.HOT_SIGNING_KEY_PATH ?? '') || '(env)'} keyId=${key.keyId}`)

// ---------- 1. 构建签名 ----------
// 自动序号：未指定 --seq 时扫 versions/ 取下一空位（同序号重签会撞"版本历史不可变"守卫）
function nextSeq(ver) {
  const versionsRoot = path.join(root, 'dist', 'feed', 'versions')
  if (!fs.existsSync(versionsRoot)) return 1
  let max = 0
  for (const ch of fs.readdirSync(versionsRoot)) {
    const dir = path.join(versionsRoot, ch)
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      const m = new RegExp(`^${ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-hot\\.(\\d+)$`).exec(name)
      if (m) max = Math.max(max, Number(m[1]))
    }
  }
  return max + 1
}
const hasBaseShell = fs.existsSync(path.join(root, 'dist', 'feed', 'versions', 'shell', pkgVersion, 'manifest.json'))
const hasVersionHot =
  fs.existsSync(path.join(root, 'dist', 'feed', 'versions', 'payload', pkgVersion, 'manifest.json')) ||
  fs.existsSync(path.join(root, 'dist', 'feed', 'versions', 'renderer', pkgVersion, 'manifest.json'))
const explicitChannel = take('channel')
const explicitSeq = take('seq')
// 「发版本」与「重发 331MB 壳」解耦：
// 默认只发 hot（renderer+payload），仅显式传 --with-shell 或 --channel both 时才打三通道壳基座；
// 首次发布该 X.Y.Z 版本时直接使用 seq=0（产出干净版本号 0.26.1 而非 0.26.1-hot.1），同一版本号再次补发则自动递增 -hot.N。
const channel = explicitChannel || (has('with-shell') ? 'both' : 'hot')
const seq = explicitSeq ?? (channel === 'both' || (!hasVersionHot && !hasBaseShell) ? '0' : String(nextSeq(pkgVersion)))
const versionLabel = seq === '0' ? pkgVersion : `${pkgVersion}-hot.${seq}`
console.log(`[ship] 版本: ${versionLabel}（channel=${channel}, seq=${seq}）`)
const releaseArgs = ['scripts/release-hot.mjs', '--key-id', key.keyId, '--seq', seq, '--channel', channel]
run('构建+签名+自检', 'node', releaseArgs, { env: key.env })

// ---------- 2. 部署 ----------
if (!has('skip-deploy')) {
  run('上传 feed + nginx reload', 'node', ['scripts/deploy-feed.mjs'])
}

// ---------- 3. git ----------
if (!has('skip-git')) {
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })
  if (!status.stdout.trim()) {
    console.log('\n[ship] 工作区干净，跳过 git 提交')
  } else {
    const prefix = seq === '0' ? `chore(ship): 发布 v${versionLabel}` : `chore(ship): 热更发布 ${versionLabel}`
    const message = `${prefix}${note ? ' — ' + note : ''}（${channel} 签名产物已${has('skip-deploy') ? '生成' : '部署'}）`
    run('git 提交', 'git', ['add', '-A'])
    run('git 提交', 'git', ['commit', '-m', message])
  }
  run(`git 推送 origin ${branch}`, 'git', ['push', 'origin', branch])
}

console.log('\n[ship][DONE] 发布流水线完成')
