import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  parsePorcelainV2Z, sanitizeGitOutput,
  type GitApplyDeliveryData, type GitApplyDeliveryInput, type GitDeliveryFile, type GitDeliveryReport,
  type GitDeliveryVerdict, type GitUiResult, type ParsedPorcelainV2
} from '../../shared/git-ui'
import { GENERATED_EXCLUDES } from '../git'
import { runGitStream, type GitStreamOptions } from './exec'
import { detectConflict, type RepoContext } from './guard'
import { deliverySourceForApply, type IntegrationDeps } from './integration'
import { safePath } from './refs'

export interface InspectDeliveryInput {
  root: string
  /** 队员自身改动的起点，不含领队基线回放。 */
  baseSha: string
  sourceSha: string
  worktreePath?: string
  targetSha: string
  summary?: boolean
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const LIMIT = 32 * 1024 * 1024
const TIMEOUT = 15_000
const DIFF = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=none']
const RAW = [...DIFF, '--raw', '--no-abbrev', '-z']
const exec = promisify(execFile)
const message = (err: unknown) => sanitizeGitOutput(err instanceof Error ? err.message : String(err)).slice(0, 500)

async function git(root: string, args: string[], opts: GitStreamOptions = {}) {
  const result = await runGitStream(root, ['--no-replace-objects', ...args], {
    maxBytes: LIMIT, timeoutMs: TIMEOUT, ...opts
  })
  if (result.truncated) throw new Error('Git 输出超过核对上限')
  if (!result.ok || result.timedOut || /^(fatal|error):/m.test(result.stderr)) {
    throw new Error(result.stderr || '无法读取 Git 数据')
  }
  return result
}

function oid(value: string): string {
  if (!OID.test(value)) throw new Error('缺少有效的 Git 提交或对象编号')
  return value
}

async function temporary<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-delivery-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function deliveryStatus(dir: string): Promise<ParsedPorcelainV2> {
  const { stdout, stderr } = await git(dir, [
    '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch', '-z',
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

interface Entry { mode: string; sha: string }
interface Change { path: string; before?: Entry; after?: Entry }
const equal = (a?: Entry, b?: Entry) => a?.mode === b?.mode && a?.sha === b?.sha
const regular = (entry?: Entry) => !entry || /^100(644|755)$/.test(entry.mode)
const binary = (data?: Buffer) => !!data && (data.includes(0) || !Buffer.from(data.toString()).equals(data))

function fields(raw: string): string[] {
  const result = raw.split('\0')
  if (result.pop() !== '' || raw.includes('\uFFFD')) throw new Error('Git 路径编码错误或清单不完整')
  return result
}

function changes(raw: string): Change[] {
  const parts = fields(raw)
  const out: Change[] = []
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/.exec(parts[i])
    if (!m || !parts[i + 1]) throw new Error('无法解析变更清单')
    const entry = (mode: string, sha: string) => mode === '000000' ? undefined : { mode, sha: oid(sha) }
    out.push({ path: parts[i + 1], before: entry(m[1], m[3]), after: entry(m[2], m[4]) })
  }
  return out
}

async function blobs(root: string, entries: (Entry | undefined)[]) {
  const ids = [...new Set(entries.filter(e => e && regular(e)).map(e => e!.sha))]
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

interface Evidence { file: GitDeliveryFile; change: Change; target?: Entry }

async function compare(root: string, base: string, snapshot: string, target: string): Promise<Evidence[]> {
  const [ancestor, common, raw] = await Promise.all([
    git(root, ['merge-base', '--all', base, snapshot]),
    git(root, ['merge-base', '--all', base, target]),
    git(root, ['diff', ...RAW, `${base}..${snapshot}`, '--'])
  ])
  if (ancestor.stdout.trim() !== base) throw new Error('基线不是交付快照的祖先')
  const start = oid(common.stdout.trim())
  const list = changes(raw.stdout)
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
async function evidence(input: InspectDeliveryInput, snapshot: string, refresh = false) {
  const { root, baseSha, targetSha } = input
  const key = JSON.stringify([root, oid(baseSha), oid(snapshot), oid(targetSha)])
  const cached = reports.get(key)
  if (cached && !refresh) return cached
  const rows = await compare(root, baseSha, snapshot, targetSha)
  if (rows.length <= 1000) {
    reports.set(key, rows)
    if (reports.size > 128) reports.delete(reports.keys().next().value!)
  }
  return rows
}

interface DiskFile { bytes?: Buffer; mode?: number }
interface Plan {
  file: GitDeliveryFile
  original: DiskFile
  next: DiskFile
  skip?: string
}

async function readWorkspace(root: string, name: string): Promise<DiskFile> {
  if (/^\.agentdeck-(worktrees|reports)(?:\/|$)/i.test(name)) throw new Error('不能写入托管目录')
  const dest = await safePath(root, name, true)
  const info = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return {}
  if (!info.isFile() || info.size > LIMIT) throw new Error('文件不是普通文件或过大')
  return { bytes: await readFile(dest), mode: info.mode & 0o777 }
}

const sameBytes = (a?: Buffer, b?: Buffer) => a === b || (!!a && !!b && a.equals(b))
const normalize = (bytes?: Buffer) => bytes && Buffer.from(bytes.toString().replace(/\r\n/g, '\n'))

/** merge-file 只看三个普通文件，不走仓库的 attributes、合并驱动或外部 diff。 */
async function mergeText(ours?: Buffer, base?: Buffer, theirs?: Buffer) {
  return temporary(async dir => {
    const inputs = [ours, base, theirs]
    const paths = ['ours', 'base', 'theirs']
    await Promise.all(paths.map((name, i) => writeFile(path.join(dir, name), inputs[i] ?? '')))
    const result = await runGitStream(dir, ['-c', 'merge.conflictStyle=merge', 'merge-file', '-p',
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
  })
}

async function planFiles(root: string, rows: Evidence[], mode: GitApplyDeliveryInput['mode']): Promise<Plan[]> {
  if (!rows.length) return []
  const [index, config, blob] = await Promise.all([
    git(root, ['ls-files', '-t', '--stage', '-z']),
    git(root, ['config', '--default', 'false', 'core.autocrlf']),
    blobs(root, rows.flatMap(({ change, target }) => [change.before, change.after, target]))
  ])
  const tracked = new Map<string, Entry>()
  const unsafe = new Set<string>()
  for (const line of fields(index.stdout)) {
    const m = /^(\w) (\d{6}) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(line)
    if (!m) throw new Error('无法解析主工作区索引')
    tracked.set(m[5], { mode: m[2], sha: oid(m[3]) })
    if (m[1] === 'S' || m[4] !== '0' || !regular(tracked.get(m[5]))) unsafe.add(m[5])
  }
  const plans: Plan[] = []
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
  }
  return plans
}

export async function inspectDelivery(input: InspectDeliveryInput, status?: ParsedPorcelainV2): Promise<GitDeliveryReport> {
  let snapshotSha = input.sourceSha
  const baseSha = input.baseSha
  try {
    snapshotSha = await deliverySnapshot(input.sourceSha, input.worktreePath, status)
    const rows = await evidence(input, snapshotSha)
    const files = rows.map(r => ({ ...r.file }))
    if (!input.summary) {
      const plans = await planFiles(input.root, rows.filter(x => x.file.state !== 'identical' && x.file.state !== 'superseded'), 'merge')
      const previews = new Map(plans.map(p => [p.file.path, p.file]))
      for (const file of files) Object.assign(file, previews.get(file.path))
    }
    return { baseSha, snapshotSha, includesUncommitted: snapshotSha !== input.sourceSha, verdict: verdict(files), files: input.summary ? [] : files }
  } catch (error) {
    return { baseSha, snapshotSha, includesUncommitted: snapshotSha !== input.sourceSha, files: [], verdict: 'unknown', reason: message(error) }
  }
}

/** 构造仅含本批路径的两棵树，生成「写入后 → 写入前」补丁。原始字节不经 clean 过滤。 */
async function backupPatch(root: string, plans: Plan[]) {
  return temporary(async tmp => {
    const tree = async (side: 'original' | 'next') => {
      const temporaryIndex = path.join(tmp, side)
      const entries: string[] = []
      for (const plan of plans) {
        const { bytes, mode } = plan[side]
        if (!bytes) continue
        const sha = oid((await git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes })).stdout.trim())
        entries.push(`${mode && (mode & 0o111) ? '100755' : '100644'} ${sha}\t${plan.file.path}\0`)
      }
      if (entries.length) {
        await git(root, ['-c', `core.hooksPath=${tmp}`, 'update-index', '-z', '--index-info'], { temporaryIndex, input: entries.join('') })
      }
      return oid((await git(root, ['write-tree'], { temporaryIndex })).stdout.trim())
    }
    const [from, to] = await Promise.all([tree('next'), tree('original')])
    const patch = await git(root, ['diff', ...DIFF, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', from, to, '--'], { captureBuffer: true })
    if (!patch.stdoutBuffer?.length) throw new Error('无法生成恢复补丁')
    return patch.stdoutBuffer
  })
}

async function writePlan(root: string, plan: Plan) {
  const { file, original, next } = plan
  const dest = await safePath(root, file.path, true)
  const tmp = path.join(path.dirname(dest), `.agentdeck-${randomUUID()}.tmp`)
  let created = false
  try {
    if (next.bytes) {
      await mkdir(path.dirname(dest), { recursive: true })
      await safePath(root, file.path, true)
      await writeFile(tmp, next.bytes, { flag: 'wx', mode: 0o600 })
      created = true
      if (process.platform !== 'win32' && next.mode !== undefined) await chmod(tmp, next.mode)
    }
    const now = await readWorkspace(root, file.path)
    if (!sameBytes(now.bytes, original.bytes) || now.mode !== original.mode) throw new Error('备份后工作区文件已变化')
    if (next.bytes) await rename(tmp, dest)
    else await unlink(dest)
  } finally {
    if (created) await unlink(tmp).catch(() => {})
  }
}

export async function applyDelivery(deps: IntegrationDeps, ctx: RepoContext, input: GitApplyDeliveryInput): Promise<GitUiResult<GitApplyDeliveryData>> {
  const ts = Date.now(), outputId = randomUUID(), root = ctx.repoDir
  const data: GitApplyDeliveryData = { applied: [], skipped: [], conflictFiles: [], message: '' }
  const run = async (): Promise<GitUiResult<GitApplyDeliveryData>> => {
    if (!input?.taskId || !['merge', 'theirs'].includes(input.mode) || !Array.isArray(input.files) || !input.files.length
      || !OID.test(input.expectedBaseSha) || !OID.test(input.expectedSnapshotSha)) {
      return { ok: false, code: 'bad-request', error: '交付参数不完整' }
    }
    const conflict = async () => ctx.conflictKind || await detectConflict(ctx.gitDir) || (await git(root, ['ls-files', '-u', '-z'])).stdout
    if (await conflict()) {
      return { ok: false, code: 'conflict', error: '请先处理主工作区正在进行的合并或冲突' }
    }
    const source = await deliverySourceForApply(deps, root, input)
    if (!source.ok) return source
    const { inspection, locked } = source.data
    const snapshot = await deliverySnapshot(inspection.sourceSha, inspection.worktreePath)
    if (inspection.baseSha !== input.expectedBaseSha || snapshot !== input.expectedSnapshotSha) {
      return { ok: false, code: 'stale-ref', error: '交付基线或内容已变化，请刷新后重试' }
    }
    const rows = await evidence(inspection, snapshot, true)
    const names = new Set(input.files)
    const selected = rows.filter(r => names.has(r.file.path))
    if (selected.length !== names.size) return { ok: false, code: 'bad-request', error: '所选文件不属于这份交付' }
    const plans = await planFiles(root, selected, input.mode)
    const writes = plans.filter(p => !p.skip && p.file.merge !== 'applied')
    if (writes.length) {
      const patch = await backupPatch(root, writes)
      if (patch.length <= 2 * 1024 * 1024) data.backupPath = await deps.output.backup(root, 'apply-delivery', patch)
      else {
        // 超过命令日志备份上限（常见于图片、模型等素材）时改存到 Git 目录，不让整批合入失败
        const dir = path.join(ctx.gitDir, 'agentdeck-trash', randomUUID())
        await mkdir(dir, { recursive: true, mode: 0o700 })
        data.backupPath = path.join(dir, 'apply-delivery.patch')
        await writeFile(data.backupPath, patch, { flag: 'wx', mode: 0o600 })
      }
      if (!data.backupPath) throw new Error('备份失败，未写入任何文件')
      if (await conflict()) return { ok: false, code: 'conflict', error: '主工作区已进入合并或冲突状态' }
      if ((await git(root, ['rev-parse', 'HEAD'])).stdout.trim() !== inspection.targetSha) {
        return { ok: false, code: 'stale-ref', error: '目标提交已变化，请刷新后重试' }
      }
    }
    if (locked()) return { ok: false, code: 'locked-by-task', error: '来源任务正在运行或执行 Git 操作' }
    for (const plan of plans) {
      const name = plan.file.path
      try {
        if (plan.skip || locked()) {
          data.skipped.push({ path: name, reason: plan.skip || '来源任务已开始运行' })
          continue
        }
        if (plan.file.merge !== 'applied') await writePlan(root, plan)
        if (plan.file.merge === 'conflict') data.conflictFiles.push(name)
        else data.applied.push(name)
      } catch (error) {
        data.skipped.push({ path: name, reason: message(error) })
      }
    }
    data.message = `已合入 ${data.applied.length} 个文件，冲突 ${data.conflictFiles.length} 个，跳过 ${data.skipped.length} 个`
    return { ok: true, data }
  }
  const result = await run().catch((error): GitUiResult<GitApplyDeliveryData> => ({ ok: false, code: 'git-failed', error: message(error) }))
  deps.output.record({
    id: outputId, repoDir: root, ts, durationMs: Date.now() - ts, cmd: `AgentDeck apply-delivery ${JSON.stringify(input?.taskId)}`,
    ok: result.ok, code: result.ok ? 0 : 1, stdout: result.ok ? data.message : '', stderr: result.ok ? '' : result.error, backupPath: data.backupPath
  })
  return { ...result, outputId }
}
