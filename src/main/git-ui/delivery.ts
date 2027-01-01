import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  parsePorcelainV2Z, sanitizeGitOutput,
  type GitApplyDeliveryInput, type GitDeliveryFile, type GitDeliveryReport,
  type GitDeliveryVerdict, type ParsedPorcelainV2
} from '../../shared/git-ui'
import { GENERATED_EXCLUDES } from '../git'
import { runGitStream, runGitStreamForDeliveryInspection, type GitStreamOptions } from './exec'
import { safePath } from './safe-path'

export interface InspectDeliveryInput {
  root: string
  /** 队员自身改动的起点，不含领队基线回放。 */
  baseSha: string
  sourceSha: string
  /** 仅由已核验恢复凭据的来源解析提供。 */
  archivedSnapshotSha?: string
  worktreePath?: string
  targetSha: string
  summary?: boolean
}

export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const LIMIT = 32 * 1024 * 1024
const TIMEOUT = 15_000
export const DIFF = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=none']
const RAW = [...DIFF, '--raw', '--no-abbrev', '-z']
const exec = promisify(execFile)
export const message = (err: unknown) => sanitizeGitOutput(err instanceof Error ? err.message : String(err)).slice(0, 500)

interface DeliveryObjectDirectories {
  read?: string
  write?: string
  indexes?: ReadonlyMap<string, string>
}

const objectDirectories = new AsyncLocalStorage<DeliveryObjectDirectories & { pending: Set<Promise<unknown>>; closing: boolean }>()

/** 只作用于本次历史核对所用的交付 Git 封装。 */
export function withDeliveryObjectDirectories<T>(directories: DeliveryObjectDirectories, inspect: () => Promise<T>): Promise<T> {
  const scope = { ...directories, pending: new Set<Promise<unknown>>(), closing: false }
  return objectDirectories.run(scope, async () => {
    try { return await inspect() } finally {
      scope.closing = true
      // Promise.all can reject while sibling Git subprocesses still hold the temporary files.
      await Promise.allSettled(scope.pending)
    }
  })
}

async function deliveryGit(root: string, args: string[], opts: GitStreamOptions, directory?: string) {
  const command = ['--no-replace-objects', ...args]
  const options = { maxBytes: LIMIT, timeoutMs: TIMEOUT, ...opts }
  const scope = objectDirectories.getStore()
  if (scope?.closing) throw new Error('交付核对已结束')
  const running = scope
    ? runGitStreamForDeliveryInspection(root, [
      '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...command
    ], options, directory)
    : runGitStream(root, command, options)
  scope?.pending.add(running)
  try {
    const result = await running
    if (result.truncated) throw new Error('Git 输出超过核对上限')
    if (!result.ok || result.timedOut || /^(fatal|error):/m.test(result.stderr)) {
      throw new Error(result.stderr || '无法读取 Git 数据')
    }
    return result
  } finally {
    scope?.pending.delete(running)
  }
}

export function git(root: string, args: string[], opts: GitStreamOptions = {}) {
  const directories = objectDirectories.getStore()
  const index = directories?.indexes?.get(root)
  return deliveryGit(root, args, index && !opts.temporaryIndex ? { ...opts, temporaryIndex: index } : opts, directories?.read)
}

export function gitObjectWriter(root: string, args: string[], opts: GitStreamOptions = {}) {
  const writer = objectDirectories.getStore()?.write
  if (!writer && objectDirectories.getStore()) throw new Error('交付核对尚未创建临时对象库')
  // Git for Windows may register LFS system-wide. Even if attributes change during
  // inspection, capturing a file must never invoke LFS against the real Git directory.
  const command = writer ? [
    '-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=',
    '-c', 'filter.lfs.required=true', ...args
  ] : args
  return deliveryGit(root, command, opts, writer)
}

export function oid(value: string): string {
  if (!OID.test(value)) throw new Error('缺少有效的 Git 提交或对象编号')
  return value
}

export async function temporary<T>(fn: (dir: string) => Promise<T>, parent?: string): Promise<T> {
  const writer = objectDirectories.getStore()?.write
  const dir = await mkdtemp(path.join(parent ?? (writer ? path.dirname(writer) : os.tmpdir()), 'agentdeck-delivery-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function deliveryStatus(dir: string, config: readonly string[] = []): Promise<ParsedPorcelainV2> {
  const { stdout, stderr } = await git(dir, [
    '-c', 'core.fsmonitor=false', ...config, 'status', '--porcelain=v2', '--branch', '-z',
    '--untracked-files=all', '--ignore-submodules=none', '--no-renames'
  ])
  if (stderr.trim()) throw new Error(stderr)
  // git add 只能记录子模块提交，无法打包其工作区，更不能把这种树判为空交付。
  if (/(?:^|\0)[12] .. S.(?:M.|.U) /.test(stdout)) throw new Error('来源子模块有未提交内容，无法生成完整快照')
  const status = parsePorcelainV2Z(stdout, Number.MAX_SAFE_INTEGER)
  oid(status.headSha)
  if (!status.branch && !status.detached) throw new Error('无法确认工作树分支')
  return status
}

/** 复制索引以保留稀疏位和 stat 缓存。status 禁用可选锁，add/write-tree 只接触副本。 */
export async function deliverySnapshot(sourceSha: string, dir?: string, knownStatus?: ParsedPorcelainV2): Promise<string> {
  if (objectDirectories.getStore()) throw new Error('历史核对需要隔离采集的快照')
  oid(sourceSha)
  if (!dir) return sourceSha
  const status = knownStatus ?? await deliveryStatus(dir)
  if (status.headSha !== sourceSha) throw new Error('工作树 HEAD 已变化')
  if (status.conflictFiles.length) throw new Error('来源工作树有未解决的冲突')
  if (!status.staged.length && !status.unstaged.length && !status.untracked.length) return sourceSha
  return temporary(async tmp => {
    const temporaryIndex = path.join(tmp, 'index')
    const [index, sparse, parent] = await Promise.all([
      git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']),
      git(dir, ['config', '--bool', '--default', 'false', 'core.sparseCheckout']),
      git(dir, ['show', '-s', '--format=%T %ct', sourceSha])
    ])
    const [original, time] = parent.stdout.trim().split(' ')
    if (!/^\d+$/.test(time) || !OID.test(original)) throw new Error('无法读取来源提交时间')
    await copyFile(index.stdout.trim(), temporaryIndex)
    const config = ['-c', `core.hooksPath=${tmp}`, '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false']
    const added = await git(dir, [...config, 'add', '-A', ...(sparse.stdout.trim() === 'true' ? ['--sparse'] : []),
      '--', '.', ...GENERATED_EXCLUDES], { temporaryIndex })
    if (/unable to|could not|cannot|failed|embedded git repository/i.test(added.stderr)) throw new Error(added.stderr)
    const tree = oid((await git(dir, [...config, 'write-tree'], { temporaryIndex })).stdout.trim())
    if (tree === original) return sourceSha
    // runGitStream 主动清除身份变量。只有 commit-tree 需要显式固定作者、提交者与时区。
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|AGENTDECK_GIT_CRED_|ELECTRON_RUN_AS_NODE)/i.test(k)))
    for (const role of ['AUTHOR', 'COMMITTER']) {
      env[`GIT_${role}_NAME`] = 'AgentDeck'
      env[`GIT_${role}_EMAIL`] = 'snapshot@agentdeck.local'
      env[`GIT_${role}_DATE`] = `@${time} +0000`
    }
    const commit = await exec('git', ['--no-replace-objects', 'commit-tree', tree, '-p', sourceSha, '-m', 'agentdeck: delivery snapshot'], {
      cwd: dir, env, windowsHide: true, timeout: TIMEOUT, maxBuffer: 4096
    })
    return oid(commit.stdout.trim())
  })
}

export interface Entry { mode: string; sha: string }
interface Change { path: string; before?: Entry; after?: Entry }
const equal = (a?: Entry, b?: Entry) => a?.mode === b?.mode && a?.sha === b?.sha
export const regular = (entry?: Entry) => !entry || /^100(644|755)$/.test(entry.mode)
export const binary = (data?: Buffer) => !!data && (data.includes(0) || !Buffer.from(data.toString()).equals(data))

export function fields(raw: string): string[] {
  const result = raw.split('\0')
  if (result.pop() !== '' || raw.includes('\uFFFD')) throw new Error('Git 路径编码错误或清单不完整')
  return result
}

function changes(raw: string, maxRows = Infinity): Change[] {
  const parts = fields(raw)
  if (parts.length / 2 > maxRows) throw new Error('交付文件贡献数超过预演上限')
  const out: Change[] = []
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/.exec(parts[i])
    if (!m || !parts[i + 1]) throw new Error('无法解析变更清单')
    const entry = (mode: string, sha: string) => mode === '000000' ? undefined : { mode, sha: oid(sha) }
    out.push({ path: parts[i + 1], before: entry(m[1], m[3]), after: entry(m[2], m[4]) })
  }
  return out
}

export async function blobs(root: string, entries: (Entry | undefined)[], links = false) {
  const ids = [...new Set(entries.filter(e => e && (regular(e) || (links && e.mode === '120000'))).map(e => e!.sha))]
  const map = new Map<string, Buffer>()
  if (ids.length) {
    const data = (await git(root, ['cat-file', '--batch'], { input: ids.join('\n') + '\n', captureBuffer: true })).stdoutBuffer!
    let offset = 0
    for (const id of ids) {
      const end = data.indexOf(10, offset)
      const [sha, type, size] = data.toString('ascii', offset, end).split(' ')
      offset = end + 1 + Number(size)
      if (end < 0 || sha !== id || type !== 'blob' || !/^\d+$/.test(size) || data[offset] !== 10) throw new Error('文件对象缺失或不完整')
      map.set(id, data.subarray(end + 1, offset))
      offset++
    }
    if (offset !== data.length) throw new Error('文件对象读取异常')
  }
  return (entry?: Entry) => entry ? map.get(entry.sha) : undefined
}

function multiset(lines: string[]) {
  const counts = new Map<string, number>()
  for (const line of lines) {
    const key = line.trim()
    if (key.length > 3) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function compareLines(file: GitDeliveryFile, patch: string, target: Buffer, unchanged: boolean) {
  const lines = patch.split('\n')
  const first = lines.findIndex(line => line.startsWith('@@ '))
  const body = first < 0 ? [] : lines.slice(first + 1)
  const current = multiset(target.toString().split('\n'))
  const hits = (prefix: string) => {
    let total = 0, matched = 0
    const missing: string[] = []
    for (const [line, count] of multiset(body.filter(l => l.startsWith(prefix)).map(l => l.slice(1)))) {
      total += count
      const found = Math.min(count, current.get(line) ?? 0)
      matched += found
      if (found < count && missing.length < 8) missing.push(line.slice(0, 200))
    }
    return { total, matched, missing }
  }
  const added = hits('+'), removed = hits('-')
  file.matchedLines = added.matched
  file.totalLines = added.total
  if (unchanged) return
  if (!added.total) {
    if (!body.some(l => l.startsWith('+')) && removed.total && removed.matched < removed.total) {
      file.state = removed.matched ? 'partial' : 'contained'
    }
  } else if (added.matched) {
    file.state = added.matched === added.total && (!removed.total || removed.matched < removed.total) ? 'contained' : 'partial'
    if (added.missing.length) file.missingLines = added.missing
  }
}

/** 目标分支也改过这个文件，且新增行大多能找到：多半是合入后又被继续修改 */
const mostlyLanded = (f: GitDeliveryFile) => f.state === 'partial' && !!f.totalLines
  && f.matchedLines! < f.totalLines && f.matchedLines! * 3 >= f.totalLines * 2

function verdict(files: GitDeliveryFile[]): GitDeliveryVerdict {
  if (!files.length) return 'empty'
  if (files.every(f => f.state === 'identical' || f.state === 'superseded')) return 'landed'
  if (files.every(f => f.state !== 'missing' && f.state !== 'partial')) return 'likely-landed'
  // 只归入「待你确认」，不算已合入，也不会被批量清理。短小改动容易碰巧重合，须另有整文件一致或足够多的命中行
  const evidence = files.some(f => f.state === 'identical' || f.state === 'superseded')
    || files.reduce((sum, f) => sum + (f.matchedLines ?? 0), 0) >= 20
  if (evidence && files.every(f => (f.state !== 'missing' && f.state !== 'partial') || mostlyLanded(f))) return 'likely-landed'
  return files.every(f => f.state === 'missing') ? 'pending' : 'partial'
}

export interface Evidence { file: GitDeliveryFile; change: Change; target?: Entry }

async function compare(root: string, base: string, snapshot: string, target: string, batchLimit?: number): Promise<Evidence[]> {
  const [ancestor, common, raw] = await Promise.all([
    git(root, ['merge-base', '--all', base, snapshot]),
    git(root, ['merge-base', '--all', base, target]),
    git(root, ['diff', ...RAW, `${base}..${snapshot}`, '--'])
  ])
  if (ancestor.stdout.trim() !== base) throw new Error('基线不是交付快照的祖先')
  const start = oid(common.stdout.trim())
  const list = changes(raw.stdout, batchLimit)
  if (!list.length) return []
  // 全部路径一次读完。过长时省略路径过滤，避免 Windows 命令行上限。
  const names = list.map(c => c.path)
  const paths = names.join(' ').length < 12000 ? names : []
  const tree = await git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-t', '-z', target, '--', ...paths])
  const current = new Map<string, Entry>()
  for (const row of fields(tree.stdout)) {
    const match = /^(\d{6}) \w+ ([a-f0-9]+)\t([\s\S]+)$/.exec(row)
    if (!match) throw new Error('无法解析目标文件清单')
    current.set(match[3], { mode: match[1], sha: oid(match[2]) })
  }
  const result = list.map((change): Evidence => {
    const { path, before, after } = change
    const target = current.get(path)
    const file: GitDeliveryFile = { path, status: !after ? 'D' : !before ? 'A' : 'M', state: equal(target, after) ? 'identical' : 'missing' }
    return { file, change, target }
  })
  const pending = result.filter(x => x.file.state === 'missing')
  if (pending.length && start !== target) {
    const history = await git(root, ['--literal-pathspecs', 'log', '--format=', '--full-history', '-m', ...RAW,
      `${start}..${target}`, '--', ...paths])
    const wanted = new Map(pending.map(x => [x.file.path, x]))
    for (const { path, after } of changes(history.stdout)) {
      const found = wanted.get(path)
      if (found && equal(found.change.after, after)) found.file.state = 'superseded'
    }
  }
  if (batchLimit !== undefined) {
    const stats = await git(root, ['diff', ...DIFF, '--numstat', '-z', base, snapshot, '--'])
    const binaries = new Set(fields(stats.stdout).filter(row => row.startsWith('-\t-\t')).map(row => row.slice(4)))
    for (const { file } of result) if (binaries.has(file.path)) file.binary = true
    return result
  }
  const blob = await blobs(root, result.flatMap(({ change, target }) => [change.before, change.after, target]))
  for (const { file, change, target } of result) {
    if ([change.before, change.after, target].some(e => binary(blob(e)))) file.binary = true
    // 只有行尾不同时内容已经落地，不算缺失
    else if (file.state === 'missing' && change.after && target && change.after.mode === target.mode && regular(target)
      && sameBytes(normalize(blob(change.after)), normalize(blob(target)))
      && !sameBytes(normalize(blob(change.before)), normalize(blob(target)))) file.state = 'identical'
  }
  const text = result.filter(({ file, change, target }) => file.state === 'missing' && !file.binary
    && change.after && regular(change.before) && regular(change.after) && regular(target))
  if (text.length) {
    // 类型变化会拆成两段 patch，先过滤掉非普通文件，剩余路径与 raw 保持同一顺序。
    const subset = text.map(row => row.file.path)
    const filtered = subset.join(' ').length < 12000
    const diff = await git(root, ['--literal-pathspecs', 'diff', ...DIFF, '--unified=0', '--full-index',
      base, snapshot, '--', ...(filtered ? subset : [])])
    const patches = diff.stdout.split(/^diff --git /m).slice(1)
    const order = filtered ? text : result
    if (patches.length !== order.length) throw new Error('补丁与文件清单不一致')
    const patchByPath = new Map(order.map((row, i) => [row.file.path, patches[i]]))
    for (const { file, change, target } of text) {
      const patch = patchByPath.get(file.path)!
      if (/^Binary files /m.test(patch)) file.binary = true
      else compareLines(file, patch, blob(target) ?? Buffer.alloc(0), !target || target.sha === change.before?.sha)
    }
  }
  return result
}

// 缓存只含提交间证据，工作区与预演每次重读。避免大仓单份清单占满缓存。
const reports = new Map<string, Evidence[]>()
export async function evidence(input: InspectDeliveryInput, snapshot: string, refresh = false, batchLimit?: number) {
  const { root, baseSha, targetSha } = input
  const key = JSON.stringify([root, oid(baseSha), oid(snapshot), oid(targetSha)])
  if (batchLimit !== undefined || objectDirectories.getStore()) return compare(root, baseSha, snapshot, targetSha, batchLimit)
  const cached = reports.get(key)
  if (cached && !refresh) return cached
  const rows = await compare(root, baseSha, snapshot, targetSha)
  if (rows.length <= 1000) {
    reports.set(key, rows)
    if (reports.size > 128) reports.delete(reports.keys().next().value!)
  }
  return rows
}

export interface DiskFile { bytes?: Buffer; mode?: number }
export interface Plan {
  file: GitDeliveryFile
  original: DiskFile
  next: DiskFile
  skip?: string
}

export async function readWorkspace(root: string, name: string, strict = false): Promise<DiskFile> {
  if (/^\.agentdeck-(worktrees|reports)(?:\/|$)/i.test(name)) throw new Error('不能写入托管目录')
  const dest = await safePath(root, name, true)
  if (strict) {
    const before = await lstat(dest, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!before) return {}
    if (!before.isFile() || before.nlink !== 1n || before.size > LIMIT) throw new Error('文件含链接、类型未知或过大')
    const same = (stat: typeof before) => stat.dev === before.dev && stat.ino === before.ino && stat.mode === before.mode
      && stat.nlink === before.nlink && stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs
    const handle = await open(dest, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
    try {
      if (!same(await handle.stat({ bigint: true }))) throw new Error('工作区文件身份已变化')
      const bytes = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('工作区文件读取不完整')
        offset += bytesRead
      }
      if (!same(await handle.stat({ bigint: true })) || !same(await lstat(dest, { bigint: true }))
        || await safePath(root, name, true) !== dest) throw new Error('工作区文件在核对期间变化')
      return { bytes, mode: Number(before.mode & 0o777n) }
    } finally { await handle.close() }
  }
  const info = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return {}
  if (!info.isFile() || info.size > LIMIT) throw new Error('文件不是普通文件或过大')
  return { bytes: await readFile(dest), mode: info.mode & 0o777 }
}

export const sameBytes = (a?: Buffer, b?: Buffer) => a === b || (!!a && !!b && a.equals(b))
const normalize = (bytes?: Buffer) => bytes && Buffer.from(bytes.toString().replace(/\r\n/g, '\n'))

/** merge-file 只看三个普通文件，不走仓库的 attributes、合并驱动或外部 diff。 */
async function mergeText(ours?: Buffer, base?: Buffer, theirs?: Buffer, parent?: string) {
  return temporary(async dir => {
    const inputs = [ours, base, theirs]
    const paths = ['ours', 'base', 'theirs']
    await Promise.all(paths.map((name, i) => writeFile(path.join(dir, name), inputs[i] ?? '')))
    const run = objectDirectories.getStore() ? runGitStreamForDeliveryInspection : runGitStream
    const result = await run(dir, ['-c', 'merge.conflictStyle=merge', 'merge-file', '-p',
      '-L', '工作区', '-L', '基线', '-L', '任务交付', ...paths], { timeoutMs: TIMEOUT, maxBytes: LIMIT, captureBuffer: true })
    if (result.timedOut || result.truncated || result.code === null || result.code < 0 || result.code > 127 || result.stderr) {
      throw new Error('无法安全预演文件合并')
    }
    // 删除与修改冲突时，空文件不能代替「不存在」悄悄吞掉另一方的修改。
    if (!result.code && (!ours || !theirs)) {
      const side = (data?: Buffer) => data?.length ? data.toString().replace(/([^\n])$/, '$1\n') : ''
      return { conflict: true, bytes: Buffer.from(`<<<<<<< 工作区\n${side(ours)}=======\n${side(theirs)}>>>>>>> 任务交付\n`) }
    }
    return { conflict: !!result.code, bytes: result.stdoutBuffer! }
  }, parent)
}

export async function planFiles(root: string, rows: Evidence[], mode: GitApplyDeliveryInput['mode']): Promise<Plan[]> {
  return (await previewFiles(root, rows, mode)).plans
}

/** 逐层读取交付路径和祖先的索引项，挡住稀疏目录、子模块和未合并项。 */
export async function scopedIndex(root: string, rows: readonly Evidence[], debug = false): Promise<string> {
  const levels: Set<string>[] = []
  for (const { change } of rows) {
    const parts = change.path.split('/')
    for (let i = 0; i < parts.length; i++) {
      (levels[i] ??= new Set()).add(parts.slice(0, i + 1).join('/'))
    }
  }
  let output = ''
  for (const level of levels) {
    let args: string[] = []
    let length = 0
    const flush = async () => {
      if (!args.length) return
      output += (await git(root, ['ls-files', '--sparse', ...(debug ? ['-v', '--debug'] : ['-t']), '--stage', '-z', '--', ...args])).stdout
      if (debug && Buffer.byteLength(output) > LIMIT) throw new Error('索引证明超过预演上限')
      args = []
      length = 0
    }
    for (const name of level) {
      const glob = name.replace(/[[*?]/g, '[$&]')
      const pathspecs = [`:(literal)${name}`, `:(exclude,glob)${glob}/?*`, `:(exclude,glob)${glob}/?*/**`]
      const size = JSON.stringify(pathspecs).length
      if (length + size > 12_000) await flush()
      args.push(...pathspecs)
      length += size
    }
    await flush()
  }
  return output
}

export function parseScopedIndex(index: string, scoped: boolean): { tracked: Map<string, Entry>; unsafe: Set<string> } {
  const tracked = new Map<string, Entry>()
  const unsafe = new Set<string>()
  for (const line of fields(index)) {
    const m = /^(\w) (\d{6}) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(line)
    if (!m) throw new Error('无法解析主工作区索引')
    const name = scoped ? m[5].replace(/\/$/, '') : m[5]
    tracked.set(name, { mode: m[2], sha: oid(m[3]) })
    if (m[1] === 'S' || m[4] !== '0' || !regular(tracked.get(name))) unsafe.add(name)
  }
  return { tracked, unsafe }
}

const conflictMarker = /^(?:<{7,}|\|{7,}|={7,}|>{7,})(?:[ \t]|\r?$)/m

export interface VirtualDeliveryFile {
  current: DiskFile
  base: DiskFile
  source: DiskFile
}

async function previewVirtualFile(row: Evidence, { current, base, source }: VirtualDeliveryFile, verifyTemp: () => Promise<string>): Promise<Plan> {
  const { file, change } = row
  const plan: Plan = { file: { ...file }, original: current, next: current }
  const { bytes: ours } = current
  let { bytes: ancestor } = base
  let { bytes: theirs } = source
  const executableChange = !!change.after && change.after.mode !== (change.before?.mode ?? '100644')
  const isBinary = !!file.binary || [ours, ancestor, theirs].some(binary)
  if (isBinary) plan.file.binary = true

  const skip = (reason: string, state: 'conflict' | 'unknown' = 'conflict') => {
    plan.skip = reason
    plan.file.merge = state
    return plan
  }
  if (ours && !isBinary && conflictMarker.test(ours.toString())) return skip('工作区含未解决的冲突标记')
  if (executableChange && !ours && ancestor) return skip('文件删除与可执行位修改冲突')
  if (executableChange && process.platform === 'win32') return skip('Windows 工作区写入无法更新 Git 可执行位', 'unknown')
  if (!isBinary && ours?.includes('\r\n') && !ours.toString().replace(/\r\n/g, '').includes('\n') && !ancestor?.includes('\r\n')) {
    // 比较常见的 CRLF 检出。逐行混排一律直接把原字节交给 merge-file。
    if (!theirs?.includes('\r\n') || !theirs.toString().replace(/\r\n/g, '').includes('\n')) {
      const checkout = (bytes?: Buffer) => bytes && !bytes.includes('\r\n')
        ? Buffer.from(bytes.toString().replace(/\n/g, '\r\n')) : bytes
      ancestor = checkout(ancestor)
      theirs = checkout(theirs)
    }
  }

  let output = theirs
  if (sameBytes(ours, theirs) || sameBytes(ancestor, theirs)) output = ours
  else if (!sameBytes(ours, ancestor)) {
    if (isBinary) return skip('二进制文件冲突，无法自动合并')
    if (!ancestor && ours && theirs) return skip('多个来源新增了内容不同的同名文件')
    if ((ours && !theirs) || (!ours && theirs)) {
      const surviving = ours ?? theirs
      // 即使 Git 能合并空文件，也必须保留「修改与删除」的冲突。
      if (!surviving?.length) return skip('文件删除与修改冲突')
    }
    const merged = await mergeText(ours, ancestor, theirs, await verifyTemp())
    plan.file.workspaceDirty = true
    output = merged.bytes
    if (merged.conflict) {
      plan.next = { bytes: output, mode: current.mode ?? source.mode }
      return skip('三方合并有冲突')
    }
    const terminated = (bytes?: Buffer) => !!bytes?.length && bytes[bytes.length - 1] === 10
    if (output.length && ([ours, theirs].some(bytes => bytes?.length && !terminated(bytes))) && terminated(output)) {
      return skip('无法无损合并文件末行的行尾')
    }
  }
  const mode = current.mode ?? source.mode ?? 0o644
  plan.next = output ? {
    bytes: output, mode: executableChange ? (change.after?.mode === '100755' ? mode | 0o111 : mode & ~0o111) : mode
  } : {}
  plan.file.merge = sameBytes(ours, plan.next.bytes) && current.mode === plan.next.mode ? 'applied' : 'clean'
  return plan
}

export async function previewFiles(root: string, rows: Evidence[], mode: GitApplyDeliveryInput['mode'],
  inspection?: { baseSha: string; snapshotSha: string; summary?: boolean },
  virtual?: { files: ReadonlyMap<string, VirtualDeliveryFile>; verifyTemp: () => Promise<string> }) {
  const plans: Plan[] = []
  const appliedPaths = new Set<string>()
  let workspaceApplied = !!inspection && rows.length > 0
  if (!rows.length) return { plans, workspaceApplied, appliedPaths, tracked: new Map<string, Entry>(), unsafe: new Set<string>() }
  if (virtual) {
    for (const row of rows) {
      const entry = virtual.files.get(row.file.path)
      if (!entry) throw new Error('缺少虚拟工作区文件')
      plans.push(await previewVirtualFile(row, entry, virtual.verifyTemp))
    }
    return { plans, workspaceApplied, appliedPaths, tracked: new Map<string, Entry>(), unsafe: new Set<string>() }
  }
  const [index, config, blob] = await Promise.all([
    inspection ? scopedIndex(root, rows) : git(root, ['ls-files', '-t', '--stage', '-z']).then(result => result.stdout),
    git(root, ['config', '--default', 'false', 'core.autocrlf']),
    blobs(root, rows.flatMap(({ change, target }) => [change.before, change.after, target]))
  ])
  const { tracked, unsafe } = parseScopedIndex(index, !!inspection)
  const needsTextDiff = new Set<string>()
  let bytes = 0
  for (const row of rows) {
    const { target, change: { path: name, before, after } } = row
    const file = { ...row.file }
    const plan: Plan = { file, original: {}, next: {} }
    plans.push(plan)
    const parts = name.split('/')
    try {
      if (![before, after, target].every(regular) || parts.some((_, i) => unsafe.has(parts.slice(0, i + 1).join('/')))) {
        throw new Error('符号链接、子模块、稀疏或未合并路径不能自动写入')
      }
      plan.original = await readWorkspace(root, name)
      bytes += plan.original.bytes?.length ?? 0
      if (bytes > LIMIT) { plan.original = {}; throw new Error('待合入工作区文件过大') }
    } catch (error) {
      plan.skip = message(error)
      file.merge = 'unknown'
      workspaceApplied = false
      if (inspection?.summary) break
      continue
    }
    const { bytes: original, mode: originalMode } = plan.original
    const isBinary = file.binary || binary(original)
    const clean = isBinary ? (b?: Buffer) => b : normalize
    const ours = clean(original), base = clean(blob(before)), theirs = clean(blob(after))
    const indexed = tracked.get(name)
    file.workspaceDirty = !equal(indexed, target) || !sameBytes(ours, clean(blob(target)))
      || (process.platform !== 'win32' && !!originalMode && !!(originalMode & 0o111) !== (target?.mode === '100755'))
    let output = theirs
    let conflict = false
    if (mode === 'merge') {
      if (original && !indexed && !sameBytes(ours, theirs)) {
        plan.skip = '未跟踪的同名文件内容不同'
      } else if (sameBytes(ours, theirs) || sameBytes(base, theirs)) {
        output = ours
      } else if (!sameBytes(ours, base)) {
        if (isBinary) plan.skip = '二进制文件冲突，无法自动合并'
        else {
          const merged = await mergeText(ours, base, theirs)
          output = merged.bytes
          conflict = merged.conflict
        }
      }
    }
    if (plan.skip) {
      file.merge = 'conflict'
      workspaceApplied = false
      if (inspection?.summary) break
      continue
    }
    if (output) {
      const crlf = original?.includes(10) ? original.includes('\r\n')
        : blob(after)?.includes('\r\n') || config.stdout.trim() === 'true'
      const next = !isBinary && crlf ? Buffer.from(output.toString().replace(/\n/g, '\r\n')) : output
      const current = originalMode ?? 0o644
      const keepMode = originalMode !== undefined && (!before || before.mode === after?.mode)
      const permissions = keepMode || process.platform === 'win32' ? current
        : after?.mode === '100755' ? current | 0o111 : current & ~0o111
      plan.next = { bytes: sameBytes(ours, output) ? original : next, mode: permissions }
    }
    file.merge = conflict ? 'conflict'
      : sameBytes(original, plan.next.bytes) && originalMode === plan.next.mode ? 'applied' : 'clean'
    if (inspection) {
      const beforeBytes = blob(before), afterBytes = blob(after)
      // Windows 的可执行位由索引体现，磁盘 stat 无法提供此证据。
      const actualMode = process.platform === 'win32' ? indexed?.mode ?? '100644'
        : ((originalMode ?? 0) & 0o100) ? '100755' : '100644'
      const exact = sameBytes(original, afterBytes)
      const modeOnly = !!before && !!after && before.sha === after.sha
      const checkoutEol = !isBinary && !beforeBytes?.includes('\r\n') && !afterBytes?.includes('\r\n')
        && (!original?.includes('\r\n') || !original.toString().replace(/\r\n/g, '').includes('\n'))
      const sameContent = exact || (checkoutEol && sameBytes(ours, theirs))
      const fileApplied = !conflict && sameBytes(ours, output) && !(original && !binary(original) && conflictMarker.test(original.toString()))
        && (!after || (!!original && (before?.mode === after.mode || actualMode === after.mode)))
        && (sameContent || modeOnly || (!!before && !!after && !!original && checkoutEol && !sameBytes(base, theirs)))
      if (fileApplied) {
        if (!exact && !modeOnly) needsTextDiff.add(name)
        appliedPaths.add(name)
      } else {
        workspaceApplied = false
        if (inspection.summary) break
      }
    }
  }
  if (inspection && needsTextDiff.size && (workspaceApplied || !inspection.summary)) {
    // diff 属性可将合法 UTF-8 声明为二进制。只有 Git 确认是文本才接受非精确字节匹配。
    const diff = await git(root, ['diff', ...DIFF, '--numstat', '-z', inspection.baseSha, inspection.snapshotSha, '--'])
    for (const line of fields(diff.stdout)) {
      const match = /^\d+\t\d+\t([\s\S]+)$/.exec(line)
      if (match) needsTextDiff.delete(match[1])
    }
    for (const unconfirmed of needsTextDiff) {
      appliedPaths.delete(unconfirmed)
      workspaceApplied = false
    }
  }
  return { plans, workspaceApplied, appliedPaths, tracked, unsafe }
}

export interface InspectedDeliveryDetails {
  report: GitDeliveryReport
  rows: Evidence[]
  plans?: Plan[]
  appliedPaths?: Set<string>
  tracked?: Map<string, Entry>
  unsafe?: Set<string>
}

export async function inspectDeliveryDetailed(input: InspectDeliveryInput, status?: ParsedPorcelainV2): Promise<InspectedDeliveryDetails> {
  let snapshotSha = input.sourceSha
  const baseSha = input.baseSha
  try {
    snapshotSha = input.archivedSnapshotSha ?? await deliverySnapshot(input.sourceSha, input.worktreePath, status)
    const rows = await evidence(input, snapshotSha)
    const files = rows.map(r => ({ ...r.file }))
    const committed = verdict(files)
    let workspaceApplied = false
    let plans: Plan[] | undefined
    let appliedPaths: Set<string> | undefined
    let tracked: Map<string, Entry> | undefined
    let unsafe: Set<string> | undefined
    if (committed !== 'landed' && committed !== 'empty') {
      try {
        const preview = await previewFiles(input.root, rows, 'merge', { baseSha, snapshotSha, summary: input.summary })
        workspaceApplied = preview.workspaceApplied
        plans = preview.plans
        appliedPaths = preview.appliedPaths
        tracked = preview.tracked
        unsafe = preview.unsafe
        if (!input.summary) {
          const previews = new Map(preview.plans.map(p => [p.file.path, p.file]))
          for (const file of files) {
            if (file.state !== 'identical' && file.state !== 'superseded') Object.assign(file, previews.get(file.path))
          }
        }
      } catch {
        // 工作区不可核对时仍可报告目标提交的结论。
        for (const file of files) {
          if (file.state !== 'identical' && file.state !== 'superseded') file.merge = 'unknown'
        }
      }
    }
    return {
      report: {
        baseSha, snapshotSha, includesUncommitted: snapshotSha !== input.sourceSha, verdict: committed,
        files: input.summary ? [] : files, ...(workspaceApplied ? { workspaceApplied: true } : {})
      },
      rows,
      ...(plans ? { plans, appliedPaths, tracked, unsafe } : {})
    }
  } catch (error) {
    return {
      report: {
        baseSha, snapshotSha, includesUncommitted: snapshotSha !== input.sourceSha, files: [],
        verdict: 'unknown', reason: message(error)
      },
      rows: []
    }
  }
}

export async function inspectDelivery(input: InspectDeliveryInput, status?: ParsedPorcelainV2): Promise<GitDeliveryReport> {
  return (await inspectDeliveryDetailed(input, status)).report
}
