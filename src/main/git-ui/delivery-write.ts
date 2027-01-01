import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync, type BigIntStats
} from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { WriteDeliveryBatch } from '../delivery-tools'
import { detectConflict } from './guard'
import { backupPatch } from './delivery-apply'
import { binary, git, message, parseScopedIndex, sameBytes, temporary, withDeliveryObjectDirectories, type DiskFile, type Plan } from './delivery'
import { safePath } from './safe-path'

const WINDOWS = process.platform === 'win32'
const MAC = process.platform === 'darwin'
const MAX_FILE_BYTES = 32 * 1024 * 1024
const conflictMarker = /^(?:<{7,}|\|{7,}|={7,}|>{7,})(?:[ \t]|\r?$)/m
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const noEntry = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const key = (file: string) => WINDOWS ? file.toLowerCase() : MAC ? file.normalize('NFC').toLowerCase() : file
const sameNode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const modeOf = (info: BigIntStats) => Number(info.mode & 0o777n)
const sameFileShape = (a: BigIntStats, b: BigIntStats) =>
  sameNode(a, b) && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size
const sameState = (a?: BigIntStats, b?: BigIntStats) => a && b
  ? sameFileShape(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
  : a === b
const diskMode = (mode: number) => WINDOWS ? (mode & 0o200 ? 0o666 : 0o444) : mode

class StaleDelivery extends Error {}

function changed(name: string): never {
  throw new StaleDelivery(`写入期间路径或内容已变化：${name}`)
}

function copyState(side: DiskFile): DiskFile {
  if (side?.bytes === undefined && side?.mode === undefined && side) return {}
  if (!Buffer.isBuffer(side?.bytes) || side.bytes.length > MAX_FILE_BYTES
    || side.mode === undefined || !Number.isInteger(side.mode) || side.mode < 0 || side.mode > 0o777) {
    throw new Error('交付文件的字节或权限无效')
  }
  if (!binary(side.bytes) && conflictMarker.test(side.bytes.toString())) throw new Error('交付包含冲突标记')
  return { bytes: Buffer.from(side.bytes), mode: side.mode }
}

async function checkedPlans(root: string, input: readonly Plan[]): Promise<Plan[]> {
  const plans: Plan[] = []
  const names = new Set<string>()
  for (const plan of input) {
    if (plan?.file?.merge !== 'clean' || plan.skip !== undefined) throw new Error('只允许写入无冲突的交付文件')
    const name = plan.file.path
    if (typeof name !== 'string' || Buffer.from(name).toString() !== name
      || /^\.agentdeck-(worktrees|reports)(?:\/|$)/i.test(name)
      || name.split('/').some(part => {
        const plain = MAC ? part.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, '') : part
        return /^\.git$/i.test(plain) || (WINDOWS &&
          (/[<>"|?*]/.test(part) || /^(?:git~\d+|conin\$|conout\$|(?:com|lpt)[¹²³])(?:\.|$)/i.test(part)))
      })) throw new Error('拒绝不安全的交付路径')
    await safePath(root, name, true)
    const alias = key(name)
    if (names.has(alias)) throw new Error(`交付路径重复或互为别名：${name}`)
    names.add(alias)
    const original = copyState(plan.original), next = copyState(plan.next)
    if (sameBytes(original.bytes, next.bytes) && original.mode === (next.mode === undefined ? undefined : diskMode(next.mode))) {
      throw new Error(`交付文件没有可写差异：${name}`)
    }
    plans.push({ file: { ...plan.file, path: name }, original, next })
  }
  for (const name of names) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (names.has(name.slice(0, i))) throw new Error(`交付包含父子路径冲突：${name}`)
    }
  }
  return plans
}

function directory(file: string, info = stat(file)): BigIntStats | undefined {
  if (info && (!info.isDirectory() || key(realpathSync.native(file)) !== key(file))) changed(file)
  return info
}

function regularFile(file: string): BigIntStats | undefined {
  const info = stat(file)
  if (info && (!info.isFile() || info.nlink !== 1n || key(realpathSync.native(file)) !== key(file))) {
    throw new Error(`拒绝链接、路径别名或非普通文件：${file}`)
  }
  return info
}

function readStable(file: string, expected: BigIntStats): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameState(fstatSync(fd, { bigint: true }), expected)) changed(file)
    const bytes = readFileSync(fd)
    if (!sameState(fstatSync(fd, { bigint: true }), expected) || !sameState(regularFile(file), expected)) changed(file)
    return bytes
  } finally {
    closeSync(fd)
  }
}

function matches(file: string, info: BigIntStats | undefined, expected: DiskFile, written = false): boolean {
  if (!info || !expected.bytes || expected.mode === undefined) return !info && !expected.bytes
  const mode = written ? diskMode(expected.mode) : expected.mode
  return (info.mode & 0o7000n) === 0n && modeOf(info) === mode && info.size === BigInt(expected.bytes.length)
    && sameBytes(readStable(file, info), expected.bytes)
}

function pathGuard(root: string) {
  const rootInfo = directory(root)
  if (!rootInfo) changed(root)
  const parents = new Map<string, BigIntStats | undefined>()
  const created: Array<{ name: string; info: BigIntStats }> = []

  const locate = (name: string, action: 'record' | 'check' | 'create'): string => {
    const currentRoot = directory(root)
    if (!currentRoot || !sameNode(currentRoot, rootInfo)) changed(root)
    const parts = name.split('/')
    let parent = root
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part)
      const alias = key(parent)
      let info = directory(parent)
      if (action === 'record' && !parents.has(alias)) parents.set(alias, info)
      const expected = parents.get(alias)
      if (expected ? !info || !sameNode(info, expected) : !!info) changed(parent)
      if (!info && action === 'create') {
        // EEXIST means another writer created this directory after validation.
        mkdirSync(parent)
        info = directory(parent)
        if (!info) changed(parent)
        parents.set(alias, info)
        created.push({ name: path.relative(root, parent).split(path.sep).join('/'), info })
      }
    }
    return path.join(parent, parts[parts.length - 1])
  }

  const inspect = (name: string, action: 'record' | 'check') => {
    const dest = locate(name, action)
    return { dest, info: regularFile(dest) }
  }

  const cleanup = (): string[] => {
    const residual: string[] = []
    for (const { name, info } of created.reverse()) {
      try {
        const dir = locate(name, 'check')
        const now = directory(dir)
        if (now && sameNode(now, info)) rmdirSync(dir)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') residual.push(name)
      }
    }
    return residual
  }

  return { locate, inspect, cleanup }
}

async function indexGuard(root: string, plans: Plan[]) {
  const dotGit = path.join(root, '.git')
  const metadata = stat(dotGit)
  if (!metadata || (!metadata.isDirectory() && !metadata.isFile())) throw new Error('无法确认仓库的 .git 入口')
  const result = await git(root, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-path', 'index', '--shared-index-path'
  ])
  const [top, rawGitDir, rawIndex, rawShared, ...extra] = result.stdout.trimEnd().split(/\r?\n/)
  if (extra.length || !rawGitDir || !rawIndex || key(path.normalize(top)) !== key(root)) {
    throw new Error('无法确认主仓库与实际索引路径')
  }
  const gitDir = path.normalize(rawGitDir), index = path.normalize(rawIndex)
  const gitInfo = directory(gitDir)
  if (!gitInfo || key(index) !== key(path.join(gitDir, 'index'))
    || (metadata.isDirectory() && (key(gitDir) !== key(dotGit) || !sameNode(gitInfo, metadata)))) {
    throw new Error('无法确认 Git 目录或实际索引')
  }
  // Git can print a repository-relative shared index path even with --path-format=absolute.
  const shared = rawShared && path.resolve(root, rawShared)
  if (shared && (key(path.dirname(shared)) !== key(gitDir) || !/^sharedindex\.[0-9a-f]+$/.test(path.basename(shared)))) {
    throw new Error('无法确认共享索引路径')
  }
  const indexes = [index, ...(shared ? [shared] : [])].map(file => {
    const info = regularFile(file)
    if (file === shared && !info) changed(file)
    return { file, info, bytes: info && readStable(file, info) }
  })
  const check = () => {
    const now = directory(gitDir)
    const current = stat(dotGit)
    if (!current || (metadata.isDirectory() ? !sameNode(current, metadata) : !sameState(current, metadata))
      || !now || !sameNode(now, gitInfo) || stat(`${index}.lock`)) changed('Git 索引')
    for (const { file, info, bytes } of indexes) {
      const current = regularFile(file)
      // Git refreshes a shared index's timestamps when it reads it. Its identity, mode and bytes still must match.
      const same = file === shared && current && info ? sameFileShape(current, info) : sameState(current, info)
      if (!same || (current && !sameBytes(readStable(file, current), bytes))) changed('Git 索引')
    }
  }
  check()
  const { stdout } = await git(root, ['-c', 'core.fsmonitor=false', 'ls-files', '--sparse', '-t', '--stage', '-z'])
  if (/(?:^|\0)\w \d{6} [0-9a-f]+ [123]\t/.test(stdout)) throw new Error('主仓库索引存在未解决的冲突')
  const { tracked, unsafe } = parseScopedIndex(stdout, true)
  const entries = new Set([...tracked.keys()].map(key))
  const blocked = new Set([...unsafe].map(key))
  const indexParents = new Set<string>()
  for (const name of entries) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) indexParents.add(name.slice(0, i))
  }
  for (const plan of plans) {
    const name = key(plan.file.path)
    if (blocked.has(name) || indexParents.has(name)) throw new Error(`交付路径与索引中的非普通文件或目录冲突：${plan.file.path}`)
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (entries.has(name.slice(0, i))) throw new Error(`交付的父目录在索引中是文件：${plan.file.path}`)
    }
  }
  check()
  return { gitDir, check }
}

function saveFile(file: string, bytes: Buffer | string, mode?: number) {
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, bytes)
    if (mode !== undefined) fchmodSync(fd, mode)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

async function saveBackup(root: string, gitDir: string, plans: Plan[], check: () => void): Promise<string> {
  const patch = await temporary(async tmp => {
    const objects = path.join(tmp, 'objects')
    await mkdir(objects)
    return withDeliveryObjectDirectories({ read: objects, write: objects }, () =>
      backupPatch(root, plans, { allowEmpty: true, isolateIndex: true }))
  })
  check()
  const dir = mkdtempSync(path.join(gitDir, 'agentdeck-delivery-backup-'))
  const manifest = path.join(dir, 'restore.json'), reverse = path.join(dir, 'reverse.patch')
  try {
    // Git patches retain executable bits. The manifest also retains exact original permissions and bytes.
    saveFile(manifest, JSON.stringify({ version: 1, files: plans.map(({ file, original }) => ({
      path: file.path, original: original.bytes ? { mode: original.mode, base64: original.bytes.toString('base64') } : null
    })) }))
    if (patch.length) saveFile(reverse, patch)
    return patch.length ? reverse : manifest
  } catch (error) {
    for (const file of [manifest, reverse]) {
      try { unlinkSync(file) } catch (cleanupError) { if (!noEntry(cleanupError)) throw cleanupError }
    }
    rmdirSync(dir)
    throw error
  }
}

interface WriteReceipt {
  info: BigIntStats | undefined
}

function publish(
  paths: ReturnType<typeof pathGuard>, name: string, expected: WriteReceipt,
  from: DiskFile, fromWritten: boolean, to: DiskFile, before: () => void, committed: () => void,
  leftover: Set<string>
): WriteReceipt {
  const dest = paths.locate(name, to.bytes ? 'create' : 'check')
  const tmp = path.join(path.dirname(dest), `.agentdeck-${randomUUID()}.tmp`)
  const tmpName = `${name.slice(0, name.lastIndexOf('/') + 1)}${path.basename(tmp)}`
  let tempInfo: BigIntStats | undefined
  let created = false
  try {
    if (to.bytes) {
      // Track ownership as soon as the exclusive open succeeds, including failures during write or chmod.
      const fd = openSync(tmp, 'wx', 0o600)
      created = true
      try {
        tempInfo = fstatSync(fd, { bigint: true })
        writeFileSync(fd, to.bytes)
        fchmodSync(fd, to.mode!)
      } finally {
        closeSync(fd)
      }
    }
    const { info } = paths.inspect(name, 'check')
    if (!sameState(info, expected.info) || !matches(dest, info, from, fromWritten)) changed(name)
    before()
    if (!sameState(paths.inspect(name, 'check').info, expected.info)) changed(name)
    if (to.bytes) {
      if (info) {
        renameSync(tmp, dest)
        created = false
      } else {
        // Atomic no-replace, even when an external writer races this call.
        try { linkSync(tmp, dest) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') changed(name)
          throw error
        }
      }
    } else {
      unlinkSync(dest)
    }
    committed()
  } finally {
    if (created) {
      try {
        paths.locate(name, 'check')
        const now = stat(tmp)
        if (now && !tempInfo) changed(tmp)
        if (now && tempInfo && sameNode(now, tempInfo)) unlinkSync(tmp)
      } catch (error) {
        if (!noEntry(error)) {
          leftover.add(tmpName)
          throw error
        }
      }
    }
  }
  const { info } = paths.inspect(name, 'check')
  if ((to.bytes && (!info || !tempInfo || !sameNode(info, tempInfo))) || !matches(dest, info, to, true)) changed(name)
  return { info }
}

export const writeDeliveryBatch: WriteDeliveryBatch = async (inputRoot, inputPlans, validate, persist) => {
  let backupPath: string | undefined
  const applied: string[] = []
  const appliedNames = new Set<string>()
  const written: Array<{ plan: Plan; receipt?: WriteReceipt }> = []
  const leftover = new Set<string>()
  let paths: ReturnType<typeof pathGuard> | undefined
  try {
    const root = realpathSync.native(inputRoot)
    const guard = paths = pathGuard(root)
    const plans = await checkedPlans(root, inputPlans)
    const validateCaller = async () => {
      try { await validate([...applied]) } catch (error) { throw new StaleDelivery(message(error)) }
    }
    if (!plans.length) {
      await validateCaller()
      persist?.()
      return { ok: true, applied }
    }
    const index = await indexGuard(root, plans)
    const states = new Map<string, WriteReceipt>()
    for (const { file: { path: name }, original } of plans) {
      const { dest, info } = guard.inspect(name, 'record')
      if (!matches(dest, info, original)) changed(name)
      states.set(name, { info })
    }
    const revalidate = async (verifyBytes = false) => {
      await validateCaller()
      if (await detectConflict(index.gitDir)) throw new StaleDelivery('主仓库正在执行 Git 合并或恢复操作')
      index.check()
      for (const { file: { path: name }, original, next } of plans) {
        const { dest, info } = guard.inspect(name, 'check')
        const wasWritten = appliedNames.has(name)
        if (!sameState(info, states.get(name)!.info)
          || (verifyBytes && !matches(dest, info, wasWritten ? next : original, wasWritten))) changed(name)
      }
    }
    if (await detectConflict(index.gitDir)) throw new Error('主仓库正在执行 Git 合并或恢复操作')
    backupPath = await saveBackup(root, index.gitDir, plans, index.check)
    await revalidate(true)
    for (const plan of plans) {
      await revalidate()
      const name = plan.file.path
      const entry: (typeof written)[number] = { plan }
      entry.receipt = publish(guard, name, states.get(name)!, plan.original, false, plan.next, index.check, () => {
        applied.push(name)
        appliedNames.add(name)
        written.push(entry)
      }, leftover)
      states.set(name, entry.receipt)
    }
    await revalidate(true)
    // 使待办登记与写入共享失败回滚边界。此后不再执行可能失败的写操作。
    persist?.()
    return { ok: true, applied, backupPath }
  } catch (error) {
    const residual: string[] = []
    if (paths) {
      for (const { plan, receipt } of written.reverse()) {
        const name = plan.file.path
        try {
          const { dest, info } = paths.inspect(name, 'check')
          if (matches(dest, info, plan.original)) continue
          if (!receipt) changed(name)
          publish(paths, name, receipt, plan.next, true, plan.original, () => {}, () => {}, leftover)
        } catch {
          residual.push(name)
        }
      }
      residual.push(...paths.cleanup())
    }
    residual.push(...leftover)
    return { ok: false, error: message(error), ...(error instanceof StaleDelivery && { stale: true }),
      ...(backupPath && { backupPath }), ...(residual.length && { residual: [...new Set(residual)] }) }
  }
}
