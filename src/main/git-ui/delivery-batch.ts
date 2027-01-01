import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, opendir, readlink, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BatchFile, BatchSource, FileContribution, PrepareBatch } from '../delivery-tools'
import { isWithin, sameWorktreePath } from '../git/paths'
import { withReadOnlyDeliveryCapture } from './delivery-archive'
import {
  binary, blobs, deliveryStatus, evidence, fields, git, oid, parseScopedIndex, previewFiles, readWorkspace, regular,
  sameBytes, scopedIndex, withDeliveryObjectDirectories, type DiskFile, type Entry, type Evidence
} from './delivery'

const MAX_SOURCES = 64
const MAX_FILES = 2048
const MAX_BYTES = 32 * 1024 * 1024
const MAX_DIRECTORY_ENTRIES = 100_000
const pathsKey = (name: string) => name.toUpperCase().normalize('NFC')
const parents = (name: string) => name.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
const safeName = (name: string) => !/^\.agentdeck-(?:reports|worktrees)(?:\/|$)/i.test(name)
  && name.length <= 4096 && !/^(?:[^/]*\/){128}/.test(name) && name.split('/').every(part => part && !/[\x00-\x1f\x7f\\:*?"<>|\ufffd]/.test(part)
    && !/[. ]$/.test(part) && !/^(?:\.git(?:\.|$)|(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$))/i.test(part)
    && !(process.platform === 'win32' && /~\d+(?:\.|$)/.test(part)))

const bytesId = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const fileId = ({ bytes, mode }: DiskFile) => [mode ?? null, bytes ? bytesId(bytes) : null]
const equalEntry = (a?: Entry, b?: Entry) => a?.mode === b?.mode && a?.sha === b?.sha

function accountBudget() {
  let bytes = 0
  let count = 0
  return {
    remainingRows: () => MAX_FILES - count,
    addBytes(size: number) {
      bytes += size
      if (bytes > MAX_BYTES) throw new Error('整批交付内容超过预演上限')
    },
    addRows(rows: Evidence[]) {
      count += rows.length
      if (count > MAX_FILES) throw new Error('整批交付文件贡献数超过预演上限')
      for (const row of rows) this.addBytes(Buffer.byteLength(row.file.path) + 256)
    }
  }
}

async function statAt(file: string) {
  try { return await lstat(file, { bigint: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

interface DiskObservation { file: DiskFile; proof: unknown; reason?: string }

async function observeDisk(root: string, addBytes: (size: number) => void) {
  const rootStat = await lstat(root, { bigint: true })
  const dirs = new Map<string, Map<string, string[]>>()
  let listed = 0
  const namesIn = async (dir: string) => {
    const existing = dirs.get(dir)
    if (existing) return existing
    const names = new Map<string, string[]>()
    for await (const entry of await opendir(dir, { encoding: 'utf8' })) {
      if (++listed > MAX_DIRECTORY_ENTRIES) throw new Error('目标目录项目数超过预演上限')
      if (entry.name.includes('\ufffd')) throw new Error('磁盘路径无法无损解码')
      const key = pathsKey(entry.name)
      const group = names.get(key) ?? []
      group.push(entry.name)
      names.set(key, group)
    }
    dirs.set(dir, names)
    return names
  }
  const describe = async (name: string, info: BigIntStats | undefined) => {
    if (!info) return [name, 'absent']
    const dest = path.join(root, name)
    if (info.isSymbolicLink()) return [name, Number(info.mode), await readlink(dest, { encoding: 'buffer' }).then(bytesId)]
    if (info.isFile() && info.nlink === 1n && info.dev === rootStat.dev && safeName(name)) {
      const file = await readWorkspace(root, name, true)
      addBytes(file.bytes?.length ?? 0)
      return [name, fileId(file)]
    }
    return [name, Number(info.mode), String(info.size), String(info.ino), String(info.mtimeNs), String(info.ctimeNs)]
  }
  return async (name: string): Promise<DiskObservation> => {
    if (!safeName(name)) return { file: {}, proof: ['invalid', name], reason: '路径含平台保留名称或不安全字符' }
    const parts = name.split('/')
    let dir = root
    const chain: unknown[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      const relative = parts.slice(0, i + 1).join('/')
      const dest = path.join(dir, part)
      const siblings = await namesIn(dir)
      if (i > 0 && (siblings.has('.GIT') || (siblings.has('HEAD') && siblings.has('OBJECTS')
        && (siblings.has('REFS') || siblings.has('CONFIG'))))) {
        return { file: {}, proof: [...chain, 'nested-repository'], reason: '路径进入嵌套 Git 仓库' }
      }
      const aliases = siblings.get(pathsKey(part)) ?? []
      if (aliases.length > 1 || (aliases.length && aliases[0] !== part)) {
        const proof = []
        for (const alias of [...aliases].sort()) {
          const actual = [...parts.slice(0, i), alias].join('/')
          proof.push(await describe(actual, await statAt(path.join(dir, alias))))
        }
        return { file: {}, proof: [...chain, proof], reason: '磁盘存在大小写或 Unicode 路径别名' }
      }
      const info = await statAt(dest)
      if (!info) return { file: {}, proof: [...chain, [relative, 'absent']] }
      if (!aliases.length || info.dev !== rootStat.dev || info.isSymbolicLink()) {
        return { file: {}, proof: [...chain, await describe(relative, info)], reason: '磁盘路径为链接、别名或跨文件系统' }
      }
      if (i === parts.length - 1) {
        if (!info.isFile() || info.nlink !== 1n) {
          return { file: {}, proof: [...chain, await describe(relative, info)], reason: '磁盘目标为目录、硬链接或未知类型' }
        }
        const file = await readWorkspace(root, name, true)
        if (!file.bytes) throw new Error('工作区文件在核对期间消失')
        addBytes(file.bytes.length)
        return { file, proof: [...chain, fileId(file)] }
      }
      if (!info.isDirectory()) {
        return { file: {}, proof: [...chain, await describe(relative, info)], reason: '磁盘父路径不是目录' }
      }
      chain.push([relative, Number(info.mode)])
      dir = dest
    }
    throw new Error('缺少磁盘路径')
  }
}

const indexArgs = ['ls-files', '--sparse', '-v', '--stage', '-z']

function worktreeRecords(raw: string) {
  if (!raw.endsWith('\0\0')) throw new Error('无法确认 Git 登记工作树')
  return raw.slice(0, -2).split('\0\0').map(record => {
    const [name, ...rows] = record.split('\0')
    const dir = name.slice(9)
    if (!name.startsWith('worktree ') || !path.isAbsolute(dir) || dir.includes('\ufffd')) throw new Error('无法无损读取 Git 工作树路径')
    return { dir, branch: rows.find(row => row.startsWith('branch '))?.slice(7) }
  })
}

async function inspectLive(source: BatchSource) {
  const dir = source.worktreePath!
  const expectedRef = `refs/heads/${source.branch}`
  const [layout, local, ref, config, index, registered] = await Promise.all([
    git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']),
    git(source.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(dir, ['symbolic-ref', 'HEAD']),
    git(dir, ['config', '--null', '--list']),
    git(dir, indexArgs), git(source.root, ['worktree', 'list', '--porcelain', '-z'])
  ])
  const [top, gitDir, common] = layout.stdout.trimEnd().split('\n')
  const checkouts = worktreeRecords(registered.stdout).filter(tree => tree.branch === expectedRef)
  if (!top || !gitDir || !common || !sameWorktreePath(top, dir) || !sameWorktreePath(await realpath(dir), dir)
    || !sameWorktreePath(common, local.stdout.trimEnd()) || ref.stdout.trimEnd() !== expectedRef
    || checkouts.length !== 1 || !sameWorktreePath(checkouts[0].dir, dir)) {
    throw new Error('来源工作树的路径、分支或仓库已变化')
  }
  for (const name of ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
    if (await statAt(path.join(gitDir, name))) throw new Error('来源工作树有未结束的 Git 操作')
  }
  const keys = fields(config.stdout).map(entry => entry.split('\n', 1)[0].toLowerCase())
  if (keys.some(key => /^filter\.(?!lfs\.)/.test(key) || /^remote\..+\.promisor$/.test(key) || key === 'extensions.partialclone')) {
    throw new Error('来源配置了内容过滤器或按需获取对象')
  }
  const indexRows = fields(index.stdout)
  if (indexRows.some(row => !/^[HS] (?:100644|100755|120000|040000) [a-f0-9]+ 0\t/.test(row))) {
    throw new Error('来源索引含隐藏条目、子模块或未解决的冲突')
  }
  const skipped = indexRows.filter(row => row.startsWith('S '))
  if (skipped.length) {
    const sparse = await git(dir, ['config', '--bool', '--default', 'false', 'core.sparseCheckout'])
    if (sparse.stdout.trimEnd() !== 'true') throw new Error('来源索引含非稀疏流程设置的跳过条目')
    const absent = new Set<string>()
    for (const entry of skipped) {
      const name = entry.slice(entry.indexOf('\t') + 1).replace(/\/$/, '')
      if (!safeName(name)) throw new Error('稀疏索引含不安全路径')
      for (const prefix of parents(name)) {
        if (absent.has(prefix)) break
        const info = await statAt(path.join(dir, prefix))
        if (!info) { absent.add(prefix); break }
        if (!info.isDirectory() || prefix === name) throw new Error('稀疏索引跳过了已物化路径')
      }
    }
  }
  // Disable LFS before asking Git to compare the worktree. An active LFS path with
  // dirty content fails status or reaches capture, where attributes are checked.
  const status = await deliveryStatus(dir, [
    '-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.required=true',
    '-c', 'core.ignoreStat=false', '-c', 'core.fscache=false', '-c', 'core.untrackedCache=false'
  ])
  if (status.headSha !== source.sourceSha || status.conflictFiles.length) throw new Error('来源工作树 HEAD 已变化或含冲突')
  return {
    dirty: !!(status.staged.length || status.unstaged.length || status.untracked.length),
    index: bytesId(Buffer.from(index.stdout)), config: bytesId(Buffer.from(config.stdout))
  }
}

async function treeEntries(root: string, tree: string, names: string[]) {
  const entries = new Map<string, Entry>()
  let query: string[] = []
  let length = 0
  const flush = async () => {
    if (!query.length) return
    const result = await git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', oid(tree), '--', ...query])
    for (const line of fields(result.stdout)) {
      const row = /^(\d{6}) \w+ ([a-f0-9]+)\t([\s\S]+)$/.exec(line)
      if (!row) throw new Error('无法解析来源原始文件清单')
      entries.set(row[3], { mode: row[1], sha: oid(row[2]) })
    }
    query = []
    length = 0
  }
  for (const name of names) {
    const size = JSON.stringify(name).length + 1
    if (length + size > 12_000) await flush()
    query.push(name)
    length += size
  }
  await flush()
  return entries
}

interface Contribution {
  row: Evidence
  contribution: FileContribution
  committedSource?: Buffer
  targetBytes?: Buffer
  proof?: unknown
  reason?: string
}

async function gather(source: BatchSource, snapshotSha: string, budget: ReturnType<typeof accountBudget>, rawTree?: string, indexTree?: string) {
  const { root, seq, branch, baseSha, sourceSha } = source
  const rows = await evidence(source, snapshotSha, true, budget.remainingRows())
  budget.addRows(rows)
  const raw = rawTree && await treeEntries(root, rawTree, rows.filter(row => row.change.after && safeName(row.file.path)).map(row => row.file.path))
  const readLive = source.worktreePath && await observeDisk(source.worktreePath, budget.addBytes)
  const blob = await blobs(root, rows.flatMap(({ change, target }) => [change.before, change.after, target,
    raw ? raw.get(change.path) : undefined]), true)
  const contributions: Contribution[] = []
  for (const row of rows) {
    const { change: { path, before, after }, target } = row
    const rawEntry = raw ? raw.get(path) : undefined
    if (raw && after && safeName(path) && !rawEntry) throw new Error('来源快照有文件但磁盘采集缺少原始字节')
    const disk = readLive ? await readLive(path) : undefined
    const landed = blob(after)
    // Git 归一化后的对象用于历史判定。脏来源的实际字节由隔离采集出的原始树提供。
    const original = blob(rawEntry ?? after)
    if (rawEntry && (!disk?.file.bytes || !sameBytes(original, disk.file.bytes))) throw new Error('来源文件在采集后变化')
    const asFile = (entry: Entry | undefined, bytes: Buffer | undefined): DiskFile => entry
      ? { bytes, mode: regular(entry) ? (entry.mode === '100755' ? 0o755 : 0o644) : Number.parseInt(entry.mode, 8) } : {}
    const base = asFile(before, blob(before))
    const incoming = asFile(after, original)
    const targetBytes = blob(target)
    budget.addBytes((base.bytes?.length ?? 0) + (incoming.bytes?.length ?? 0) + (targetBytes?.length ?? 0)
      + (landed !== incoming.bytes ? landed?.length ?? 0 : 0))
    contributions.push({ row, contribution: { seq, branch, path, base, source: incoming }, committedSource: landed, targetBytes,
      proof: disk?.proof, reason: disk?.reason })
  }
  return { info: { seq, branch, baseSha, sourceSha, snapshotSha }, proof: [source.archivedSnapshotSha, source.worktreePath, rawTree, indexTree], contributions }
}

async function gatherSource(source: BatchSource, budget: ReturnType<typeof accountBudget>) {
  oid(source.sourceSha)
  if (!source.worktreePath) {
    const ref = `refs/heads/${source.branch}`
    const current = await git(source.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref])
    if (current.stdout !== `${ref}\0${source.sourceSha}\0\n`) throw new Error('交付来源分支已变化')
    return gather(source, oid(source.archivedSnapshotSha ?? source.sourceSha), budget)
  }
  const before = await inspectLive(source)
  if (before.dirty) {
    return withReadOnlyDeliveryCapture(source, source.targetSha, (root, capture) =>
      gather({ ...source, root }, capture.snapshotSha, budget, capture.rawTreeSha, capture.indexTreeSha))
  }
  const gathered = await gather(source, source.sourceSha, budget)
  const after = await inspectLive(source)
  if (after.dirty || after.index !== before.index || after.config !== before.config) throw new Error('来源工作树在预演期间变化')
  return { ...gathered, proof: [...gathered.proof, before.index, before.config] }
}

function collisions(names: string[]) {
  const group = new Map<string, Set<string>>()
  const files = new Set(names.map(pathsKey))
  for (const name of names) for (const prefix of parents(name)) {
    const key = pathsKey(prefix)
    const paths = group.get(key) ?? new Set<string>()
    paths.add(prefix)
    group.set(key, paths)
  }
  const prefixes = new Set<string>()
  for (const name of names) for (const prefix of parents(name).slice(0, -1)) {
    if (files.has(pathsKey(prefix))) prefixes.add(pathsKey(prefix))
  }
  return new Set(names.filter(name => parents(name).some(prefix => {
    const key = pathsKey(prefix)
    return prefixes.has(key) || group.get(key)!.size > 1
  })))
}

async function targetIndex(root: string, rows: Evidence[], addBytes: (size: number) => void) {
  const names = [...new Set(rows.map(row => row.file.path))]
  if (!names.length) return { proof: '', tracked: new Map<string, Entry>(), problem: () => undefined }
  const wanted = new Set(names.map(pathsKey))
  const spelled = new Map<string, Set<string>>()
  for (const name of names) for (const prefix of parents(name)) {
    const key = pathsKey(prefix)
    const spellings = spelled.get(key) ?? new Set<string>()
    spellings.add(prefix)
    spelled.set(key, spellings)
  }
  const aliases = new Set<string>()
  const descendants = new Set<string>()
  const flagged = new Set<string>()
  const relevant: string[] = []
  for (const row of fields((await git(root, indexArgs)).stdout)) {
    const match = /^(\w) \d{6} [a-f0-9]+ \d\t([\s\S]+)$/.exec(row)
    if (!match) throw new Error('无法解析实际索引项')
    const name = match[2].replace(/\/$/, '')
    if (name.length > 4096 || /^(?:[^/]*\/){128}/.test(name)) throw new Error('实际索引路径超出预演上限')
    const isExact = spelled.has(pathsKey(name))
    let related = isExact
    for (const prefix of parents(name).slice(0, -1)) {
      const key = pathsKey(prefix)
      if (wanted.has(key)) { descendants.add(key); related = true }
      if (spelled.has(key) && !spelled.get(key)!.has(prefix)) { aliases.add(key); related = true }
    }
    if (!related) continue
    addBytes(Buffer.byteLength(row) + 1)
    relevant.push(row)
    if (isExact && !spelled.get(pathsKey(name))!.has(name)) aliases.add(pathsKey(name))
    if (match[1] !== 'H') flagged.add(name)
  }
  const proof = relevant.length ? relevant.join('\0') + '\0' : ''
  const { tracked, unsafe } = parseScopedIndex(proof, true)
  const problem = (name: string) => {
    const chain = parents(name)
    if (chain.some(prefix => aliases.has(pathsKey(prefix)))) return '索引存在大小写或 Unicode 路径别名'
    if (descendants.has(pathsKey(name)) || chain.slice(0, -1).some(prefix => tracked.has(prefix))) return '索引有父子路径碰撞'
    if (chain.some(prefix => unsafe.has(prefix) || flagged.has(prefix))) return '索引含链接、稀疏、隐藏或未合并条目'
  }
  const selected = rows.filter(row => tracked.has(row.file.path) && !problem(row.file.path))
  const debug = await scopedIndex(root, selected, true)
  const flags = new Map<string, number>()
  const record = /H (\d{6}) ([a-f0-9]+) 0\t([^\0]+)\0  ctime: [^\n]+\n  mtime: [^\n]+\n  dev: [^\n]+\n  uid: [^\n]+\n  size: [^\n]+\tflags: ([a-f0-9]+)\n/y
  let offset = 0
  while (offset < debug.length) {
    record.lastIndex = offset
    const match = record.exec(debug)
    if (!match || !equalEntry(tracked.get(match[3]), { mode: match[1], sha: match[2] })) throw new Error('索引在预演期间变化')
    const value = Number.parseInt(match[4], 16) & ~0x200000 // Ignore the fsmonitor-valid cache bit.
    if (value) flagged.add(match[3])
    flags.set(match[3], value)
    offset = record.lastIndex
  }
  if (selected.some(row => !flags.has(row.file.path))) throw new Error('预演期间缺少实际索引条目')
  return { proof: [proof, [...flags]], tracked, problem }
}

async function targetAttributes(root: string, names: string[]) {
  const blocked = new Set<string>()
  if (!names.length) return { proof: '', blocked }
  const attributes = ['filter', 'working-tree-encoding', 'ident']
  const result = await git(root, ['check-attr', '-z', '--stdin', ...attributes], { input: names.join('\0') + '\0' })
  if (result.stderr) throw new Error('无法确认目标路径的 Git 转换属性')
  const entries = fields(result.stdout)
  let position = 0
  for (const name of names) for (const attr of attributes) {
    const [actual, key, value] = entries.slice(position, position + 3)
    if (actual !== name || key !== attr || value === undefined) throw new Error('无法解析 Git 转换属性')
    if (value !== 'unspecified' && value !== 'unset') blocked.add(name)
    position += 3
  }
  if (position !== entries.length) throw new Error('Git 转换属性清单超出预期')
  return { proof: result.stdout, blocked }
}

function matchesCheckout(disk?: Buffer, stored?: Buffer) {
  if (sameBytes(disk, stored)) return true
  if (!disk || !stored || binary(disk) || binary(stored) || stored.includes('\r\n') || !disk.includes('\r\n')) return false
  const normalized = disk.toString().replace(/\r\n/g, '')
  return !normalized.includes('\n') && Buffer.from(disk.toString().replace(/\r\n/g, '\n')).equals(stored)
}

function matchesEntry(disk: DiskFile, entry: Entry | undefined, bytes: Buffer | undefined, indexed: Entry | undefined, isBinary?: boolean) {
  const executable = process.platform === 'win32' ? indexed?.mode === '100755' : !!((disk.mode ?? 0) & 0o100)
  return (isBinary ? sameBytes(disk.bytes, bytes) : matchesCheckout(disk.bytes, bytes))
    && (!disk.bytes || executable === (entry?.mode === '100755'))
}

function conflictRanges(bytes?: Buffer) {
  const ranges: Array<{ start: number; end: number }> = []
  let start = 0
  for (const [i, line] of (bytes?.toString().split('\n') ?? []).entries()) {
    if (line.replace(/\r$/, '') === '<<<<<<< 工作区') start = i + 1
    else if (start && line.replace(/\r$/, '') === '>>>>>>> 任务交付') { ranges.push({ start, end: i + 1 }); start = 0 }
  }
  return ranges.length ? ranges : undefined
}

async function head(root: string, targetSha: string) {
  const [sha, branch] = await Promise.all([git(root, ['rev-parse', '--verify', 'HEAD']), git(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])])
  if (sha.stdout.trimEnd() !== oid(targetSha)) throw new Error('预演目标 HEAD 已变化')
  return branch.stdout.trimEnd()
}

async function mergeTempParent(root: string) {
  const [parent, listing, metadata] = await Promise.all([
    realpath(os.tmpdir()), git(root, ['worktree', 'list', '--porcelain', '-z']),
    git(root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])
  ])
  const registered = worktreeRecords(listing.stdout).map(tree => tree.dir)
  const gitDirs = metadata.stdout.trimEnd().split('\n')
  if (!registered.length || gitDirs.length !== 2 || [...registered, ...gitDirs].some(dir => !path.isAbsolute(dir)
    || sameWorktreePath(dir, parent) || isWithin(dir, parent))) throw new Error('无法确认合并临时目录位于真实仓库外')
  return parent
}

export const prepareBatch: PrepareBatch = sources => withDeliveryObjectDirectories({}, async () => {
  if (!sources.length || sources.length > MAX_SOURCES) throw new Error('批量交付单数无效或超出上限')
  const { root, targetSha } = sources[0]
  if (sources.some(source => source.root !== root || source.targetSha !== targetSha)) throw new Error('批量交付需要相同主仓库与目标')
  const targetBranch = await head(root, targetSha)
  const budget = accountBudget()
  const gathered = []
  for (const source of sources) gathered.push(await gatherSource(source, budget))
  const contributions = gathered.flatMap(source => source.contributions)
  const names = [...new Set(contributions.map(item => item.row.file.path))]
  const validNames = names.filter(safeName)
  const collisionsInBatch = collisions(validNames)
  const [index, attributes] = await Promise.all([
    targetIndex(root, contributions.filter(({ row }) => safeName(row.file.path)).map(({ row }) => row), budget.addBytes),
    targetAttributes(root, validNames)
  ])
  budget.addBytes(Buffer.byteLength(attributes.proof))
  const disk = await observeDisk(root, budget.addBytes)
  const staged = await blobs(root, contributions.filter(({ row }) => !equalEntry(row.target, index.tracked.get(row.file.path)))
    .map(({ row }) => index.tracked.get(row.file.path)))
  const workspace = new Map<string, DiskObservation>()
  for (const name of names) workspace.set(name, await disk(name))

  const result = new Map<string, BatchFile>()
  let tempParent: Promise<string> | undefined
  const verifyTemp = () => tempParent ??= mergeTempParent(root)
  const digest = createHash('sha256')
  const hash = (value: unknown) => digest.update(JSON.stringify(value)).update('\n')
  hash(['delivery-batch-v1', root, targetSha, targetBranch, gathered.map(source => [source.info, source.proof]), index.proof, attributes.proof])
  for (const item of contributions) {
    const { row, contribution, targetBytes, committedSource } = item
    const { change, target } = row
    const { path: name, seq, base, source } = contribution
    const observed = workspace.get(name)!
    const original = observed.file
    const indexed = index.tracked.get(name)
    const initialStatus = !change.after ? 'delete' : !change.before ? 'add' : 'modify'
    let file = result.get(name)
    if (!file) {
      file = { info: { path: name, seqs: [], status: initialStatus, action: 'applied' },
        plan: { file: { ...row.file, merge: 'applied' }, original, next: original }, contributions: [] }
      result.set(name, file)
      hash([name, observed.proof])
    }
    file.info.seqs.push(seq)
    file.contributions.push(contribution)
    if (row.file.binary || [base.bytes, source.bytes, original.bytes, targetBytes].some(binary)) {
      file.info.binary = file.plan.file.binary = true
      row.file.binary = true
    }
    hash([seq, name, fileId(base), fileId(source), item.proof, row.file.state, row.file.binary, change, target])
    if (file.plan.skip) continue

    const stop = (action: 'blocked' | 'conflict', reason: string, markerResult?: DiskFile) => {
      file.info.action = action
      file.info.reason = file.plan.skip = reason
      file.plan.file.merge = action === 'conflict' ? 'conflict' : 'unknown'
      file.plan.next = markerResult ?? original
      const ranges = markerResult && conflictRanges(markerResult.bytes)
      if (ranges) file.info.conflicts = ranges
    }
    const unsafe = collisionsInBatch.has(name) ? '批次存在路径别名或父子碰撞'
      : attributes.blocked.has(name) ? '目标路径含 Git 内容转换属性'
        : observed.reason ?? item.reason ?? index.problem(name)
    if (unsafe || ![change.before, change.after, target].every(regular)) {
      stop('blocked', unsafe ?? '来源或目标含符号链接、子模块或未知类型')
      continue
    }
    if (original.bytes && !indexed && !target) {
      if (!sameBytes(original.bytes, source.bytes) || !matchesEntry(original, change.after, source.bytes, undefined, row.file.binary)) {
        stop('conflict', '未跟踪的同名文件内容或模式不同')
      }
      continue
    }
    if (!equalEntry(indexed, target) && !matchesEntry(original, indexed, staged(indexed), indexed, row.file.binary)) {
      stop('blocked', '索引与磁盘有不同的本地改动')
      continue
    }
    if (row.file.state === 'identical' || row.file.state === 'superseded') {
      const sameDelivery = row.file.binary ? sameBytes(source.bytes, committedSource) : matchesCheckout(source.bytes, committedSource)
      if (!equalEntry(indexed, target) || !matchesEntry(original, target, targetBytes, indexed, row.file.binary)
        || !sameDelivery) stop('blocked', '交付已进入目标历史，保留当前用户修改或后续版本')
      continue
    }

    const current = file.plan.next
    const preview = (await previewFiles(root, [row], 'merge', undefined, {
      files: new Map([[name, { current, base, source }]]), verifyTemp
    })).plans[0]
    if (preview.skip) {
      const markers = preview.next !== current && preview.file.merge === 'conflict' ? preview.next : undefined
      if (markers) budget.addBytes(markers.bytes?.length ?? 0)
      stop(preview.file.merge === 'conflict' ? 'conflict' : 'blocked', preview.skip, markers)
    } else if (preview.file.merge !== 'applied') {
      if (preview.next.bytes !== current.bytes && preview.next.bytes !== source.bytes) budget.addBytes(preview.next.bytes?.length ?? 0)
      file.info.action = preview.file.workspaceDirty || file.info.action === 'merge' ? 'merge' : 'direct'
      file.plan.next = preview.next
      file.plan.file.merge = 'clean'
    }
  }
  for (const file of result.values()) {
    const { original, next } = file.plan
    if (!file.plan.skip && sameBytes(original.bytes, next.bytes) && original.mode === next.mode) {
      file.info.action = 'applied'
      file.plan.file.merge = 'applied'
    }
    if (!file.plan.skip && file.info.action !== 'applied') {
      file.info.status = !next.bytes ? 'delete' : !original.bytes ? 'add' : 'modify'
      file.plan.file.status = file.info.status === 'delete' ? 'D' : file.info.status === 'add' ? 'A' : 'M'
    }
    hash([file.info, fileId(original), fileId(next), file.plan.skip])
  }
  if (await head(root, targetSha) !== targetBranch) throw new Error('预演目标分支已变化')
  const sourceDigest = createHash('sha256').update(JSON.stringify([
    gathered.map(item => [item.info, item.proof]),
    contributions.map(item => [item.contribution.path, item.proof, fileId(item.contribution.source)])
  ])).digest('hex')
  return { sources: gathered.map(source => source.info), files: [...result.values()], digest: digest.digest('hex'), sourceDigest }
})
