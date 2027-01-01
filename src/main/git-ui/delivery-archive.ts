import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import type { DeliveryArchive } from '../../shared/delivery-archive'
import type { ArchiveSource, PinDelivery, RestoreDelivery, VerifyDelivery } from '../delivery-archive-contract'
import { GENERATED_EXCLUDES } from '../git/commit'
import { isWithin, sameWorktreePath, SYSTEM_SIDECAR_DIRS } from '../git/paths'
import { deliverySnapshot, fields, git, gitObjectWriter, oid, regular, temporary, withDeliveryObjectDirectories, type Entry } from './delivery'

const PREFIX = 'refs/agentdeck/deliveries/'
const LIMIT = 32 * 1024 * 1024
const SIDECARS = new Set<string>(SYSTEM_SIDECAR_DIRS)
const deflateObject = promisify(deflate)
const INDEX_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', '-c', 'core.sparseCheckout=false',
  '-c', 'core.untrackedCache=false', '-c', 'core.ignoreStat=false', '-c', 'core.fscache=false']
type Files = Map<string, Entry>
type Receipt = Omit<DeliveryArchive, 'ref'>
type ObjectType = 'blob' | 'tree' | 'commit'
type Hash = 'sha1' | 'sha256'
interface Repo { root: string; gitDir: string; common: string; hash: Hash }

function requireArchive(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`交付归档：${reason}`)
}

function objectId(type: ObjectType, bytes: Buffer, hash: Hash) {
  return createHash(hash).update(`${type} ${bytes.length}\0`).update(bytes).digest('hex')
}

function outputLines(raw: string) {
  requireArchive(!raw.includes('\ufffd') && (!raw || raw.endsWith('\n')), 'Git 输出编码错误或不完整')
  return raw ? raw.slice(0, -1).split('\n') : []
}

async function one(root: string, args: string[]) {
  const lines = outputLines((await git(root, args)).stdout)
  requireArchive(lines.length === 1 && lines[0], `无法确认 Git ${args[0]} 的输出`)
  return lines[0]
}

async function exists(file: string) {
  try { return await lstat(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function repoAt(dir: string): Promise<Repo> {
  requireArchive(path.isAbsolute(dir), '需要仓库根目录的绝对路径')
  const root = await realpath(dir)
  requireArchive(sameWorktreePath(root, dir), '仓库路径经过链接')
  const dotGit = await lstat(path.join(root, '.git'))
  requireArchive(dotGit.isDirectory() || dotGit.isFile(), 'Git 元数据入口不是普通文件或目录')
  const result = await git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-object-format'])
  const [top, gitDir, common, hash, ...extra] = outputLines(result.stdout)
  requireArchive(!extra.length && top && sameWorktreePath(top, root) && path.isAbsolute(gitDir ?? '') && path.isAbsolute(common ?? '')
    && (hash === 'sha1' || hash === 'sha256'), '无法确认仓库与对象库归属')
  const [actualGitDir, actualCommon] = await Promise.all([realpath(gitDir), realpath(common)])
  requireArchive(sameWorktreePath(actualGitDir, gitDir) && sameWorktreePath(actualCommon, common), 'Git 元数据目录经过链接')
  return { root, gitDir: actualGitDir, common: actualCommon, hash }
}

async function configFor(repo: Repo, worktree: boolean) {
  const config = fields((await git(repo.root, ['config', '--null', '--list'])).stdout)
  const keys = config.map(entry => entry.split('\n', 1)[0].toLowerCase())
  requireArchive(!keys.some(key => key === 'extensions.partialclone' || /^remote\..+\.promisor$/.test(key)), '不支持按需获取的 Git 对象')
  requireArchive(!(await exists(path.join(repo.common, 'objects', 'info', 'alternates')))
    && !(await exists(path.join(repo.common, 'info', 'grafts')))
    && await one(repo.root, ['rev-parse', '--is-shallow-repository']) === 'false', '对象依赖外部对象库或历史不完整')
  if (worktree) {
    // Git for Windows 默认安装 LFS，实际使用过滤器的文件仍由 rejectAttributes 拒绝。
    requireArchive(!keys.some(key => /^filter\.(?!lfs\.)/.test(key)), '仓库配置了 Git 内容过滤器')
    for (const key of ['core.sparseCheckout', 'index.sparse']) {
      requireArchive(await one(repo.root, ['config', '--bool', '--default', 'false', key]) === 'false', '不支持稀疏工作树或索引')
    }
  }
  return config
}

async function commit(repo: Repo, sha: string) {
  const result = await git(repo.root, ['cat-file', 'commit', oid(sha)], { captureBuffer: true })
  const bytes = result.stdoutBuffer!
  const split = bytes.indexOf('\n\n')
  requireArchive(split > 0 && objectId('commit', bytes, repo.hash) === sha, '提交对象缺失或内容与对象编号不符')
  const [tree, ...headers] = bytes.subarray(0, split).toString().split('\n')
  const time = /^committer .+ (\d+) [+-]\d{4}$/.exec(headers.find(line => line.startsWith('committer ')) ?? '')?.[1]
  requireArchive(tree.startsWith('tree ') && time, '提交对象缺少树或时间')
  return { bytes, tree: oid(tree.slice(5)), time, parents: headers.filter(line => line.startsWith('parent ')).map(line => oid(line.slice(7))) }
}

async function validateHistory(repo: Repo, baseSha: string, sourceSha: string) {
  oid(baseSha)
  oid(sourceSha)
  const [base, source, ancestor] = await Promise.all([
    commit(repo, baseSha), commit(repo, sourceSha), one(repo.root, ['merge-base', '--all', baseSha, sourceSha])
  ])
  requireArchive(ancestor === baseSha, '基线不是来源提交的祖先')
  return { base, source }
}

async function worktrees(repo: Repo) {
  const listing = await git(repo.root, ['worktree', 'list', '--porcelain', '-z'])
  requireArchive(!listing.stderr && listing.stdout.endsWith('\0\0'), '无法确认已登记的工作树')
  return listing.stdout.slice(0, -2).split('\0\0').map(record => {
    const [head, ...fields] = record.split('\0')
    requireArchive(head.startsWith('worktree ') && path.isAbsolute(head.slice(9)) && !head.includes('\ufffd'), '工作树路径无法无损读取')
    return { root: head.slice(9), branch: fields.find(field => field.startsWith('branch '))?.slice(7) }
  })
}

async function outsideWorktrees(repo: Repo) {
  const parent = await realpath(os.tmpdir())
  for (const tree of await worktrees(repo)) {
    requireArchive(!sameWorktreePath(tree.root, parent) && !isWithin(tree.root, parent), '临时目录位于仓库的工作树内')
  }
  return parent
}

async function sourceAt(repo: Repo, source: ArchiveSource) {
  requireArchive(typeof source.branch === 'string' && source.branch.length > 0, '缺少来源分支')
  const ref = `refs/heads/${source.branch}`
  await git(repo.root, ['check-ref-format', ref])
  requireArchive(await directRefs(repo, [ref]).then(refs => refs.get(ref)) === source.sourceSha, '来源分支 HEAD 已变化')
  const checkedOut = (await worktrees(repo)).filter(tree => tree.branch === ref)
  if (source.worktreePath === undefined) {
    requireArchive(!checkedOut.length, '来源分支仍有工作树，必须提供路径')
    return
  }
  const worktree = await repoAt(source.worktreePath)
  requireArchive(checkedOut.length === 1 && sameWorktreePath(checkedOut[0].root, worktree.root)
    && sameWorktreePath(worktree.common, repo.common)
    && await one(worktree.root, ['symbolic-ref', 'HEAD']) === ref
    && await one(worktree.root, ['rev-parse', '--verify', 'HEAD']) === source.sourceSha, '工作树的仓库、分支或 HEAD 已变化')
  return worktree
}

function safeName(name: string) {
  const parts = name.split('/')
  requireArchive(parts.every(part => part && !/[\x00-\x1f\x7f\\:*?"<>|\ufffd]/.test(part) && !/[. ]$/.test(part)
    && !/^(?:\.git|git~\d+|\.git~\d+|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)), `无法安全恢复路径 ${name}`)
  requireArchive(!SIDECARS.has(parts[0].toLowerCase()), `系统目录包含 Git 内容 ${name}`)
}

function addPath(paths: Map<string, string>, name: string) {
  const key = name.normalize('NFC').toLowerCase()
  requireArchive(!paths.has(key), `文件名冲突 ${name}`)
  paths.set(key, name)
}

function equalFiles(left: Files, right: Files) {
  return left.size === right.size && [...left].every(([name, entry]) => {
    const other = right.get(name)
    return other?.sha === entry.sha && other.mode === entry.mode
  })
}

async function settledIndex(repo: Repo) {
  for (const name of ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
    requireArchive(!(await exists(path.join(repo.gitDir, name))), `工作树有未结束的 Git 操作 ${name}`)
  }
  const index = await readRegular(path.join(repo.gitDir, 'index'))
  const result = await git(repo.root, ['-c', 'core.fsmonitor=false', 'ls-files', '--stage', '--debug', '-v', '--sparse', '-z'])
  const entries: Files = new Map()
  const debug = /  ctime: [^\n]+\n  mtime: [^\n]+\n  dev: [^\n]+\n  uid: [^\n]+\n  size: [^\n]+\tflags: ([0-9a-f]+)\n/y
  let offset = 0
  while (offset < result.stdout.length) {
    const end = result.stdout.indexOf('\0', offset)
    const row = /^(\w) (\d{6}) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(result.stdout.slice(offset, end))
    requireArchive(end >= 0 && row, '索引清单无法完整解析')
    const [, tag, mode, sha, stage, name] = row
    const entry = { mode, sha: oid(sha) }
    debug.lastIndex = end + 1
    const flags = debug.exec(result.stdout)
    requireArchive(flags && tag === 'H' && stage === '0' && regular(entry)
      && (Number.parseInt(flags[1], 16) & ~0x200000) === 0 && !entries.has(name), `索引含冲突、隐藏位或不支持的条目 ${name}`)
    safeName(name)
    entries.set(name, entry)
    offset = debug.lastIndex
  }
  requireArchive(index.equals(await readRegular(path.join(repo.gitDir, 'index'))), '归档期间索引已变化')
  return { entries, index }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink
}

async function readRegular(file: string, known?: BigIntStats) {
  const before = known ?? await lstat(file, { bigint: true })
  requireArchive(before.isFile() && before.nlink === 1n && before.size <= LIMIT, `文件存在链接、特殊类型或超出归档上限 ${file}`)
  const handle = await open(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  try {
    requireArchive(sameFile(before, await handle.stat({ bigint: true })), `文件身份已变化 ${file}`)
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      requireArchive(bytesRead > 0, `文件读取不完整 ${file}`)
      offset += bytesRead
    }
    requireArchive(sameFile(before, await handle.stat({ bigint: true })) && sameFile(before, await lstat(file, { bigint: true })), `文件在归档期间变化 ${file}`)
    return bytes
  } finally { await handle.close() }
}

async function diskFiles(repo: Repo, shadow?: string) {
  const files: Files = new Map()
  const paths = new Map<string, string>()
  const rootStat = await lstat(repo.root, { bigint: true })
  const pending = ['']
  while (pending.length) {
    const dir = pending.pop()!
    const absolute = path.join(repo.root, dir)
    const before = await lstat(absolute, { bigint: true })
    requireArchive(before.isDirectory() && before.dev === rootStat.dev && sameWorktreePath(await realpath(absolute), absolute), `目录包含链接或挂载点 ${dir}`)
    const names = (await readdir(absolute, { encoding: 'buffer' })).map(bytes => {
      const name = bytes.toString()
      requireArchive(Buffer.from(name).equals(bytes), '磁盘路径无法无损编码')
      return name
    })
    const folded = new Set(names.map(name => name.toLowerCase()))
    requireArchive(!dir || !(folded.has('head') && folded.has('objects') && (folded.has('refs') || folded.has('config'))), `存在嵌套 Git 仓库 ${dir}`)
    for (const part of names) {
      if (!dir && part === '.git') continue
      const name = dir ? `${dir}/${part}` : part
      const full = path.join(repo.root, name)
      const info = await lstat(full, { bigint: true })
      if (!dir && SIDECARS.has(part)) {
        requireArchive(info.isDirectory(), '系统目录包含链接或非目录内容')
        if (part === '.agentdeck-worktrees') {
          requireArchive(!(await readdir(full)).length, '来源仍包含下级工作树或登记')
        }
        continue
      }
      safeName(name)
      addPath(paths, name)
      requireArchive(info.dev === rootStat.dev, `路径位于其他文件系统 ${name}`)
      if (info.isDirectory()) {
        if (shadow) await mkdir(path.join(shadow, name))
        pending.push(name)
        continue
      }
      const bytes = await readRegular(full, info)
      const executable = process.platform !== 'win32' && (info.mode & 0o100n) !== 0n
      files.set(name, { mode: executable ? '100755' : '100644', sha: objectId('blob', bytes, repo.hash) })
      if (shadow) {
        const copy = path.join(shadow, name)
        await writeFile(copy, bytes, { flag: 'wx' })
        if (executable) await chmod(copy, 0o755)
      }
    }
    requireArchive(sameFile(before, await lstat(absolute, { bigint: true })), `目录在归档期间变化 ${dir}`)
  }
  return files
}

async function rejectAttributes(repo: Repo, names: Set<string>) {
  if (!names.size) return
  const attrs = ['filter', 'working-tree-encoding', 'ident']
  const result = fields((await git(repo.root, ['check-attr', '-z', '--stdin', ...attrs], { input: [...names].join('\0') + '\0' })).stdout)
  let offset = 0
  for (const name of names) for (const attr of attrs) {
    requireArchive(result[offset] === name && result[offset + 1] === attr && ['unspecified', 'unset'].includes(result[offset + 2]), `存在内容转换属性或无法核验 ${name}`)
    offset += 3
  }
  requireArchive(offset === result.length, 'Git 属性清单不完整')
}

async function useIndex(repo: Repo, tmp: string, index: string, args: string[], workTree?: string, input?: string) {
  return gitObjectWriter(repo.root, [...INDEX_CONFIG, '-c', `core.hooksPath=${tmp}`,
    ...(workTree ? [`--git-dir=${repo.gitDir}`, `--work-tree=${workTree}`] : []), ...args], { temporaryIndex: index, input })
}

async function writeTree(repo: Repo, tmp: string, index: string, files: Files) {
  await useIndex(repo, tmp, index, ['read-tree', '--empty'])
  if (files.size) {
    const input = [...files].map(([name, { mode, sha }]) => `${mode} ${sha}\t${name}\0`).join('')
    requireArchive(Buffer.byteLength(input) <= LIMIT, '归档路径清单超出核对上限')
    await useIndex(repo, tmp, index, ['update-index', '-z', '--index-info'], undefined, input)
  }
  return oid((await useIndex(repo, tmp, index, ['write-tree'])).stdout.trim())
}

async function hashDisk(repo: Repo, shadow: string, raw: Files, index: Files) {
  const known = new Set([...index.values()].map(entry => entry.sha))
  const files = new Map<string, string>()
  for (const [name, entry] of raw) if (!known.has(entry.sha)) {
    files.set(entry.sha, name)
    known.add(entry.sha)
  }
  if (!files.size) return
  const input = [...files.values()].map(name => path.join(shadow, name).split(path.sep).join('/')).join('\n') + '\n'
  requireArchive(!/[\r"]/.test(input) && Buffer.byteLength(input) <= LIMIT, '磁盘文件清单无法安全传给 Git')
  const ids = outputLines((await gitObjectWriter(repo.root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input })).stdout)
  requireArchive(ids.length === files.size && [...files.keys()].every((sha, i) => sha === ids[i]), '磁盘文件的对象编号与读回字节不一致')
}

async function treeList(repo: Repo, sha: string, recursive: boolean) {
  const args = ['ls-tree', ...(recursive ? ['-r', '-t'] : []), '-z', oid(sha)]
  return fields((await git(repo.root, args)).stdout).map(row => {
    const parsed = /^(\d{6}) (tree|blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(row)
    requireArchive(parsed, 'Git 树清单不完整')
    const [, mode, type, id, name] = parsed
    return { mode, type: type as ObjectType, sha: oid(id), name }
  })
}

async function fileTree(repo: Repo, sha: string, objects?: Map<string, ObjectType>) {
  objects?.set(sha, 'tree')
  const files: Files = new Map()
  const paths = new Map<string, string>()
  const directories = new Set<string>()
  for (const { mode, type, sha: id, name } of await treeList(repo, sha, true)) {
    safeName(name)
    addPath(paths, name)
    if (type === 'tree' && mode === '040000') directories.add(name)
    else {
      requireArchive(type === 'blob' && regular({ mode, sha: id }), `归档含链接、子模块或不支持的路径 ${name}`)
      files.set(name, { mode, sha: id })
    }
    objects?.set(id, type)
  }
  const populated = new Set<string>()
  for (const name of files.keys()) {
    const parts = name.split('/')
    parts.pop()
    while (parts.length) { populated.add(parts.join('/')); parts.pop() }
  }
  requireArchive(populated.size === directories.size && [...directories].every(name => populated.has(name)), 'Git 树含无法恢复的空目录')
  return files
}

type Captured = Pick<Receipt, 'snapshotSha' | 'indexTreeSha' | 'rawTreeSha' | 'dirty'>
interface CaptureIsolation {
  objects: string
  indexes: Map<string, string>
  baseTree: string
  sourceTime: string
}

/** Git may refresh sharedindex.* even when optional locks are disabled. Inspect the copy first. */
function rejectSplitIndex(index: Buffer, hash: Hash) {
  const hashLength = hash === 'sha1' ? 20 : 32
  const end = index.length - hashLength
  requireArchive(end >= 12 && index.toString('ascii', 0, 4) === 'DIRC', 'Git 索引格式错误')
  const version = index.readUInt32BE(4)
  requireArchive(version >= 2 && version <= 4, '不支持的 Git 索引版本')
  const entries = index.readUInt32BE(8)
  let offset = 12
  for (let i = 0; i < entries; i++) {
    const start = offset
    const flags = start + 40 + hashLength
    requireArchive(flags + 2 < end, 'Git 索引条目不完整')
    offset = flags + 2
    if (index.readUInt16BE(flags) & 0x4000) offset += 2
    if (version === 4) {
      // v4 paths start with a variable-length prefix and lack entry padding.
      while (offset < end && (index[offset++] & 0x80)) { /* find the end of the prefix */ }
    }
    const nameEnd = index.indexOf(0, offset)
    requireArchive(offset < end && nameEnd >= offset && nameEnd < end, 'Git 索引路径不完整')
    offset = version === 4 ? nameEnd + 1 : start + Math.ceil((nameEnd + 1 - start) / 8) * 8
  }
  while (offset < end) {
    requireArchive(offset + 8 <= end, 'Git 索引扩展不完整')
    const extension = index.toString('ascii', offset, offset + 4)
    requireArchive(extension !== 'link', '不支持拆分索引')
    requireArchive(/^[A-Z]/.test(extension), 'Git 索引包含不支持的扩展')
    offset += 8 + index.readUInt32BE(offset + 4)
  }
  requireArchive(offset === end, 'Git 索引长度不匹配')
}

async function freezeIndex(repo: Repo, copy: string, indexes: Map<string, string>) {
  const live = path.join(repo.gitDir, 'index')
  const bytes = await readRegular(live)
  rejectSplitIndex(bytes, repo.hash)
  await writeFile(copy, bytes, { flag: 'wx' })
  indexes.set(repo.root, copy)
  return async () => requireArchive(bytes.equals(await readRegular(live)), '核对期间现场索引已变化')
}

async function verifyAndSeedIndex(repo: Repo, objects: Map<string, ObjectType>, entries: Files, directory: string) {
  const staged = new Set([...entries.values()].map(entry => entry.sha))
  for (const sha of staged) objects.set(sha, 'blob')
  const parents = new Set<string>()
  await batchObjects(repo, objects, async (sha, bytes) => {
    if (!staged.has(sha)) return
    const parent = path.join(directory, sha.slice(0, 2))
    if (!parents.has(parent)) {
      await mkdir(parent)
      parents.add(parent)
    }
    const object = await deflateObject(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    await writeFile(path.join(parent, sha.slice(2)), object, { flag: 'wx' })
  })
}

async function stageDisk(repo: Repo, tmp: string, index: string, indexTree: string, shadow: string, excludes: readonly string[] = []) {
  await useIndex(repo, tmp, index, ['read-tree', indexTree], shadow)
  const added = await useIndex(repo, tmp, index, ['add', '-A', '--', '.', ...excludes], shadow)
  requireArchive(added.stderr.split('\n').every(line => !line || /^warning: in the working copy of .+, (?:LF will be replaced by CRLF|CRLF will be replaced by LF) the next time Git touches it$/.test(line)), 'Git 无法完整盘点暂存和磁盘内容')
  return oid((await useIndex(repo, tmp, index, ['write-tree'], shadow)).stdout.trim())
}

async function captureSnapshot(repo: Repo, source: ArchiveSource, sourceTree: string, inclusiveTree: string, indexTree: string, tmp: string, shadow: string, isolation?: CaptureIsolation) {
  if (!isolation) return deliverySnapshot(source.sourceSha, repo.root)
  if (inclusiveTree !== sourceTree || indexTree !== sourceTree) {
    const tree = await stageDisk(repo, tmp, path.join(tmp, 'delivery-index'), indexTree, shadow, GENERATED_EXCLUDES)
    requireArchive(tree === inclusiveTree, '交付快照漏收生成物规则排除的路径或其他磁盘改动')
  }
  if (inclusiveTree === sourceTree) return source.sourceSha
  requireArchive(/^utf-?8$/i.test(await one(repo.root, ['config', '--default', 'UTF-8', 'i18n.commitEncoding'])), '不支持非 UTF-8 的快照提交编码')
  // 使用与普通 commit-tree 相同的对象字节。预览不启动签名程序，也不会写入源对象库。
  return writeObject(repo, 'commit', snapshotBytes(inclusiveTree, source.sourceSha, isolation.sourceTime, 'agentdeck: delivery snapshot'))
}

async function capture(repo: Repo, source: ArchiveSource, sourceTree: string, tmp: string, isolation?: CaptureIsolation): Promise<{ captured: Captured; confirm: () => Promise<void> }> {
  const checkExpected = (snapshot: string) => requireArchive(source.expectedSnapshotSha === undefined
    || oid(source.expectedSnapshotSha) === snapshot, '当前交付与预期快照不一致')
  const worktree = await sourceAt(repo, source)
  const objects = new Map<string, ObjectType>()
  if (isolation) await fileTree(repo, isolation.baseTree, objects)
  if (!worktree) {
    checkExpected(source.sourceSha)
    if (isolation) {
      await fileTree(repo, sourceTree, objects)
      await batchObjects(repo, objects)
    }
    return {
      captured: { snapshotSha: source.sourceSha, indexTreeSha: sourceTree, dirty: false },
      confirm: async () => { await sourceAt(repo, source) }
    }
  }

  const beforeConfig = await configFor(worktree, true)
  const confirmIndex = isolation && await freezeIndex(worktree, path.join(tmp, 'source-index'), isolation.indexes)
  const { index, entries } = await settledIndex(worktree)
  await confirmIndex?.()
  const committed = await fileTree(worktree, sourceTree, isolation ? objects : undefined)
  const shadow = path.join(tmp, 'disk')
  await mkdir(shadow)
  const raw = await diskFiles(worktree, shadow)
  const names = new Set([...raw.keys(), ...entries.keys(), ...committed.keys()])
  await rejectAttributes(worktree, names)
  if (isolation) await verifyAndSeedIndex(worktree, objects, entries, isolation.objects)

  const indexTreeSha = await writeTree(worktree, tmp, path.join(tmp, 'stage-index'), entries)
  const inclusiveTree = await stageDisk(worktree, tmp, path.join(tmp, 'inclusive-index'), indexTreeSha, shadow)
  const inclusiveFiles = await fileTree(worktree, inclusiveTree)
  requireArchive(inclusiveFiles.size === raw.size && [...raw.keys()].every(name => inclusiveFiles.has(name)), '工作树含有未知忽略文件，或 Git 漏收了磁盘路径')

  const snapshotSha = await captureSnapshot(worktree, source, sourceTree, inclusiveTree, indexTreeSha, tmp, shadow, isolation)
  checkExpected(snapshotSha)
  requireArchive((await commit(worktree, snapshotSha)).tree === inclusiveTree, '交付快照漏收生成物规则排除的路径或其他磁盘改动')
  await hashDisk(worktree, shadow, raw, entries)
  const rawTreeSha = await writeTree(worktree, tmp, path.join(tmp, 'raw-index'), raw)

  const confirm = async () => {
    const finalDisk = await diskFiles(worktree)
    const finalIndex = await settledIndex(worktree)
    await confirmIndex?.()
    const finalConfig = await configFor(worktree, true)
    await rejectAttributes(worktree, names)
    requireArchive(equalFiles(raw, finalDisk) && index.equals(finalIndex.index) && equalFiles(entries, finalIndex.entries)
      && JSON.stringify(beforeConfig) === JSON.stringify(finalConfig), '归档期间工作树、索引或配置已变化')
    await sourceAt(repo, source)
  }
  return { captured: { snapshotSha, indexTreeSha, rawTreeSha, dirty: snapshotSha !== source.sourceSha || indexTreeSha !== sourceTree }, confirm }
}

async function writeObject(repo: Repo, type: ObjectType, bytes: Buffer) {
  const sha = oid((await gitObjectWriter(repo.root, ['hash-object', '-w', '-t', type, '--stdin'], { input: bytes })).stdout.trim())
  requireArchive(sha === objectId(type, bytes, repo.hash), 'Git 写入了不匹配的对象编号')
  return sha
}

function snapshotBytes(tree: string, parent: string, time: string, message: string) {
  const identity = `AgentDeck <snapshot@agentdeck.local> ${time} +0000`
  return Buffer.from(`tree ${tree}\nparent ${parent}\nauthor ${identity}\ncommitter ${identity}\n\n${message}\n`)
}

function receiptBytes(receipt: Receipt) {
  const { branch, baseSha, sourceSha, snapshotSha, indexTreeSha, rawTreeSha, dirty, createdAt } = receipt
  return Buffer.from(JSON.stringify({ branch, baseSha, sourceSha, snapshotSha, indexTreeSha, rawTreeSha, dirty, createdAt }) + '\n')
}

async function directRefs(repo: Repo, refs: string[]) {
  const output = await git(repo.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...refs])
  requireArchive(!output.stderr, 'Git 引用读取不完整')
  const result = new Map<string, string>()
  for (const row of outputLines(output.stdout)) {
    const [ref, sha, symbolic, ...extra] = row.split('\0')
    if (!refs.includes(ref)) continue
    requireArchive(!extra.length && symbolic === '' && !result.has(ref), `引用不是直接引用 ${ref}`)
    result.set(ref, oid(sha))
  }
  return result
}

async function confirmRefs(repo: Repo, ref: string, snapshotSha: string, proofSha: string) {
  const proofRef = `${ref}-proof`
  const refs = await directRefs(repo, [ref, proofRef])
  requireArchive(refs.get(ref) === oid(snapshotSha) && refs.get(proofRef) === proofSha, '恢复引用丢失或已被修改')
}

async function updateArchiveRefs(repo: Repo, tmp: string, action: 'create' | 'delete', ref: string, snapshotSha: string, proofSha: string) {
  // 两个引用同时创建或按旧值撤回，证据提交使暂存树和原始磁盘树成为 GC 可达对象。
  await git(repo.root, ['-c', `core.hooksPath=${tmp}`, 'update-ref', '--stdin'], {
    input: `start\noption no-deref\n${action} ${ref} ${snapshotSha}\noption no-deref\n${action} ${ref}-proof ${proofSha}\nprepare\ncommit\n`
  })
}

async function batchObjects(repo: Repo, expected: Map<string, ObjectType>, consume?: (sha: string, bytes: Buffer) => Promise<void>) {
  if (!expected.size) return
  const input = [...expected.keys()].join('\n') + '\n'
  requireArchive(Buffer.byteLength(input) <= LIMIT, 'Git 对象清单超出核对上限')
  const sizes = outputLines((await git(repo.root, ['cat-file', '--batch-check'], { input })).stdout)
  requireArchive(sizes.length === expected.size, 'Git 对象清单缺失')
  let batch: Array<{ sha: string; type: ObjectType; size: number }> = []
  let total = 0
  const flush = async () => {
    if (!batch.length) return
    const records = batch.map(item => item.sha).join('\n') + '\n'
    const data = (await git(repo.root, ['cat-file', '--batch'], { input: records, captureBuffer: true })).stdoutBuffer!
    let offset = 0
    for (const { sha, type, size } of batch) {
      const end = data.indexOf(10, offset)
      requireArchive(end >= 0 && data.toString('ascii', offset, end) === `${sha} ${type} ${size}`
        && data[end + 1 + size] === 10, 'Git 对象内容被截断或损坏')
      const bytes = data.subarray(end + 1, end + 1 + size)
      requireArchive(objectId(type, bytes, repo.hash) === sha, `Git 对象内容与编号不符 ${sha}`)
      if (consume) await consume(sha, bytes)
      offset = end + size + 2
    }
    requireArchive(offset === data.length, 'Git 对象读取有多余数据')
    batch = []
    total = 0
  }
  let position = 0
  for (const [sha, type] of expected) {
    const [id, actualType, length, ...extra] = sizes[position++].split(' ')
    const size = Number(length)
    requireArchive(id === sha && actualType === type && /^\d+$/.test(length) && !extra.length && size + 128 <= LIMIT, `Git 对象缺失、类型异常或超出上限 ${sha}`)
    if (total + size + 128 > LIMIT) await flush()
    batch.push({ sha, type, size })
    total += size + 128
  }
  await flush()
}

/** 在本次主进程核对期间保留临时对象，使交付证据可读取快照及其源对象。 */
export async function withReadOnlyDeliveryCapture<T>(
  source: ArchiveSource, targetSha: string, inspect: (root: string, captured: Captured) => Promise<T>
): Promise<T> {
  // Discover metadata paths before creating anything. This phase only runs repository probes.
  const { repo, parent } = await withDeliveryObjectDirectories({}, async () => {
    const repo = await repoAt(source.root)
    return { repo, parent: await outsideWorktrees(repo) }
  })
  const liveObjects = path.join(repo.common, 'objects')
  requireArchive(![repo.common, repo.gitDir].some(dir => sameWorktreePath(dir, parent) || isWithin(dir, parent)), '临时目录位于 Git 元数据内')
  requireArchive(!/[\r\n]/.test(liveObjects) && (await lstat(liveObjects)).isDirectory()
    && sameWorktreePath(await realpath(liveObjects), liveObjects), '无法确认源对象库路径')

  return temporary(async tmp => {
    const read = path.join(tmp, 'read-objects')
    const write = path.join(tmp, 'objects')
    // Git 的写入路径可能刷新已存在的 alternate 对象。只有读命令能看见源对象库。
    await mkdir(path.join(read, 'info'), { recursive: true })
    await mkdir(write)
    await writeFile(path.join(read, 'info', 'alternates'), [write, liveObjects].map(dir => dir.split(path.sep).join('/')).join('\n') + '\n', { flag: 'wx' })
    const indexes = new Map<string, string>()
    return withDeliveryObjectDirectories({ read, write, indexes }, async () => {
      const targetConfig = await configFor(repo, false)
      const confirmIndex = await freezeIndex(repo, path.join(tmp, 'target-index'), indexes)
      const history = await validateHistory(repo, source.baseSha, source.sourceSha)
      const target = await commit(repo, targetSha)
      await batchObjects(repo, new Map([[target.tree, 'tree']]))
      const { captured, confirm } = await capture(repo, source, history.source.tree, tmp, {
        objects: write, indexes, baseTree: history.base.tree, sourceTime: history.source.time
      })
      const result = await inspect(repo.root, captured)
      await confirm()
      await confirmIndex()
      requireArchive(JSON.stringify(targetConfig) === JSON.stringify(await configFor(repo, false)), '核对期间目标仓库配置已变化')
      return result
    })
  }, parent)
}

async function readArchive(repo: Repo, archive: DeliveryArchive) {
  const { ref, branch, baseSha, sourceSha, snapshotSha, indexTreeSha, rawTreeSha, dirty, createdAt } = archive
  requireArchive(typeof ref === 'string' && ref.startsWith(PREFIX) && typeof branch === 'string' && branch.length > 0
    && typeof dirty === 'boolean' && Number.isSafeInteger(createdAt) && createdAt > 0, '恢复凭据格式无效')
  const proofSha = oid(ref.slice(PREFIX.length))
  await confirmRefs(repo, ref, snapshotSha, proofSha)
  await git(repo.root, ['check-ref-format', `refs/heads/${branch}`])
  const { base, source } = await validateHistory(repo, baseSha, sourceSha)
  const snapshot = snapshotSha === sourceSha ? source : await commit(repo, snapshotSha)
  if (snapshotSha !== sourceSha) {
    requireArchive(snapshot.tree !== source.tree && snapshot.bytes.equals(snapshotBytes(snapshot.tree, sourceSha, source.time, 'agentdeck: delivery snapshot')), '交付快照与来源提交不对应')
  }
  requireArchive(dirty === (snapshotSha !== sourceSha || indexTreeSha !== source.tree)
    && (rawTreeSha !== undefined || (!dirty && indexTreeSha === source.tree)), '凭据的暂存、磁盘或脏状态不一致')
  const proof = await commit(repo, proofSha)
  requireArchive(proof.parents.length === 1 && proof.parents[0] === snapshotSha, '恢复证据与快照不对应')
  const manifest = new Map((await treeList(repo, proof.tree, false)).map(item => [item.name, item]))
  const metadata = receiptBytes(archive)
  const metadataSha = objectId('blob', metadata, repo.hash)
  requireArchive(manifest.size === (rawTreeSha === undefined ? 2 : 3) && manifest.get('receipt')?.mode === '100644'
    && manifest.get('receipt')?.sha === metadataSha && manifest.get('index')?.mode === '040000'
    && manifest.get('index')?.sha === oid(indexTreeSha)
    && (rawTreeSha === undefined || (manifest.get('raw')?.mode === '040000' && manifest.get('raw')?.sha === oid(rawTreeSha))), '恢复凭据与固定的提交或文件树不对应')
  const objects = new Map<string, ObjectType>([[proof.tree, 'tree'], [metadataSha, 'blob']])
  const trees = new Map<string, Files>()
  for (const sha of new Set([base.tree, source.tree, snapshot.tree, indexTreeSha, rawTreeSha ?? indexTreeSha])) {
    trees.set(sha, await fileTree(repo, sha, objects))
  }
  await batchObjects(repo, objects)
  const raw = trees.get(rawTreeSha ?? indexTreeSha)!
  const normalized = trees.get(snapshot.tree)!
  requireArchive(raw.size === normalized.size && [...raw.keys()].every(name => normalized.has(name)), '磁盘树的路径与交付快照不符')
  await confirmRefs(repo, ref, snapshotSha, proofSha)
  return { raw, index: trees.get(indexTreeSha)!, sourceTree: source.tree, proofSha }
}

export const pinDelivery: PinDelivery = async source => {
  const repo = await repoAt(source.root)
  await configFor(repo, false)
  await outsideWorktrees(repo)
  const history = await validateHistory(repo, source.baseSha, source.sourceSha)
  return temporary(async tmp => {
    const { captured, confirm } = await capture(repo, source, history.source.tree, tmp)
    const receipt: Receipt = {
      branch: source.branch, baseSha: source.baseSha, sourceSha: source.sourceSha,
      ...captured, createdAt: Date.now()
    }
    const metadata = await writeObject(repo, 'blob', receiptBytes(receipt))
    const contents = `040000 tree ${receipt.indexTreeSha}\tindex\0`
      + (receipt.rawTreeSha === undefined ? '' : `040000 tree ${receipt.rawTreeSha}\traw\0`)
      + `100644 blob ${metadata}\treceipt\0`
    const tree = oid((await git(repo.root, ['mktree', '-z'], { input: contents })).stdout.trim())
    const proofSha = await writeObject(repo, 'commit', snapshotBytes(tree, receipt.snapshotSha, String(Math.floor(receipt.createdAt / 1000)), `agentdeck: delivery archive ${randomUUID()}`))
    const ref = PREFIX + proofSha
    await sourceAt(repo, source)
    await updateArchiveRefs(repo, tmp, 'create', ref, receipt.snapshotSha, proofSha)
    const archive = { ref, ...receipt }
    try {
      await readArchive(repo, archive)
      await confirm()
      await confirmRefs(repo, ref, receipt.snapshotSha, proofSha)
      return archive
    } catch (error) {
      try { await updateArchiveRefs(repo, tmp, 'delete', ref, receipt.snapshotSha, proofSha) } catch (rollback) {
        throw new AggregateError([error, rollback], `交付归档校验失败且无法撤回恢复引用 ${ref}。${String(error)}。${String(rollback)}`)
      }
      throw error
    }
  })
}

export const verifyDelivery: VerifyDelivery = async (root, archive, source) => {
  const repo = await repoAt(root)
  await configFor(repo, false)
  const { sourceTree, proofSha } = await readArchive(repo, archive)
  if (source) {
    const supplied = await repoAt(source.root)
    requireArchive(sameWorktreePath(supplied.common, repo.common) && source.branch === archive.branch && source.baseSha === archive.baseSha
      && source.sourceSha === archive.sourceSha && (source.worktreePath !== undefined) === (archive.rawTreeSha !== undefined), '来源与恢复凭据不对应')
    await outsideWorktrees(repo)
    await temporary(async tmp => {
      const { captured, confirm } = await capture(repo, source, sourceTree, tmp)
      requireArchive(captured.snapshotSha === archive.snapshotSha && captured.indexTreeSha === archive.indexTreeSha
        && captured.rawTreeSha === archive.rawTreeSha && captured.dirty === archive.dirty, '来源工作树或索引已漂移')
      await confirm()
    })
    await confirmRefs(repo, archive.ref, archive.snapshotSha, proofSha)
  }
}

async function materialize(repo: Repo, destination: string, raw: Files) {
  const names = new Map<string, string[]>()
  for (const [name, { sha }] of raw) {
    const files = names.get(sha) ?? []
    files.push(name)
    names.set(sha, files)
  }
  const createdDirectories = new Set<string>()
  await batchObjects(repo, new Map([...names.keys()].map(sha => [sha, 'blob'])), async (sha, bytes) => {
    for (const name of names.get(sha)!) {
      const parts = name.split('/')
      parts.pop()
      let parent = destination
      for (const part of parts) {
        parent = path.join(parent, part)
        if (!createdDirectories.has(parent)) {
          await mkdir(parent)
          createdDirectories.add(parent)
        }
        requireArchive((await lstat(parent)).isDirectory() && sameWorktreePath(await realpath(parent), parent), '恢复目录在写入期间被替换')
      }
      const file = path.join(destination, name)
      await writeFile(file, bytes, { flag: 'wx' })
      if (process.platform !== 'win32' && raw.get(name)?.mode === '100755') await chmod(file, 0o755)
    }
  })
}

export const restoreDelivery: RestoreDelivery = async (root, archive) => {
  const repo = await repoAt(root)
  await configFor(repo, false)
  const { raw, index, proofSha } = await readArchive(repo, archive)
  const parent = await outsideWorktrees(repo)
  return temporary(async tmp => {
    const destination = await mkdtemp(path.join(parent, 'agentdeck-restored-'))
    try {
      await git(repo.root, ['-c', `core.hooksPath=${tmp}`, 'worktree', 'add', '--detach', '--no-checkout', destination, archive.sourceSha])
      const restored = await repoAt(destination)
      requireArchive(sameWorktreePath(restored.common, repo.common) && await one(destination, ['rev-parse', '--verify', 'HEAD']) === archive.sourceSha, '恢复目录的仓库或 HEAD 不符')
      await git(destination, [...INDEX_CONFIG, '-c', `core.hooksPath=${tmp}`, 'read-tree', archive.indexTreeSha])
      await materialize(repo, destination, raw)
      const [actualIndex, actualRaw] = await Promise.all([settledIndex(restored), diskFiles(restored)])
      if (process.platform === 'win32' && archive.rawTreeSha === undefined) {
        // Windows 的可执行位来自暂存区。
        for (const [name, entry] of actualRaw) entry.mode = index.get(name)?.mode ?? entry.mode
      }
      requireArchive(equalFiles(actualRaw, raw) && equalFiles(actualIndex.entries, index), '恢复后的暂存与磁盘未通过读回校验')
      await confirmRefs(repo, archive.ref, archive.snapshotSha, proofSha)
      return { path: destination }
    } catch (error) {
      throw new Error(`交付恢复未完成，已保留新建目录 ${destination}。${String(error)}`, { cause: error })
    }
  })
}
