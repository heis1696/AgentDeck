import { createHash } from 'node:crypto'
import fs, { type BigIntStats } from 'node:fs'
import path from 'node:path'

export const MAX_CHECKPOINT_FILE = 128 * 1024

export function checkpointHash(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

export function safeCheckpointPath(name: string) {
  return !!name && name.length <= 1024 && name.split('/').every(part =>
    !!part && part !== '.' && part !== '..' && !/^\.(?:git|agentdeck-worktrees|agentdeck-reports|agentdeck-checkpoint-.*)$/i.test(part)
    && !/[\\:<>|?*"\x00-\x1f\ufffd]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
}

export function checkpointPathKey(name: string) {
  return name.normalize('NFC').toLowerCase()
}

export function isCheckpointText(bytes: Buffer) {
  return bytes.length <= MAX_CHECKPOINT_FILE && !bytes.includes(0) && Buffer.from(bytes.toString('utf8')).equals(bytes)
}

function stat(file: string) {
  try { return fs.lstatSync(file, { bigint: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

function identity(info: BigIntStats) {
  if (!info.ino) throw new Error('无法核对文件系统身份')
  return `${info.dev}:${info.ino}`
}

function dirIdentity(dir: string) {
  const info = stat(dir)
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('工作区路径缺失或包含链接')
  return identity(info)
}

export function checkpointDirectory(dir: string) {
  if (!path.isAbsolute(dir)) throw new Error('工作区路径不是绝对路径')
  const resolved = path.resolve(dir)
  const anchor = path.parse(resolved).root
  let cursor = anchor
  const parts = path.relative(anchor, resolved).split(path.sep).filter(Boolean)
  const identities = [dirIdentity(anchor)]
  for (const part of parts) {
    cursor = path.join(cursor, part)
    identities.push(dirIdentity(cursor))
  }
  const canonical = fs.realpathSync.native(resolved)
  if (path.relative(resolved, canonical)) throw new Error('工作区路径包含链接或别名')
  return { path: canonical, key: checkpointHash(JSON.stringify([canonical, identities])) }
}

export interface FileStamp {
  id: string
  hash: string
  mode: number
  mtime: string
  ctime: string
}

export interface FileRead {
  parent: ReturnType<typeof checkpointDirectory>
  file: string
  stamp: FileStamp | null
  bytes: Buffer | null
}

function statKey(info: BigIntStats) {
  return `${identity(info)}:${info.nlink}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function regularFile(info: BigIntStats) {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > MAX_CHECKPOINT_FILE || (info.mode & 0o7000n)) {
    throw new Error('文件是链接、特殊文件或超过大小限制')
  }
}

export function readCheckpointFile(root: string, name: string): FileRead {
  if (!safeCheckpointPath(name)) throw new Error('文件路径无法安全核验')
  const base = path.resolve(root)
  const file = path.join(base, name)
  const parent = checkpointDirectory(path.dirname(file))
  for (let cursor = path.dirname(file); cursor !== base; cursor = path.dirname(cursor)) {
    if (stat(path.join(cursor, '.git'))) throw new Error('文件属于嵌套的 Git 工作区')
  }
  const initial = stat(file)
  if (!initial) return { parent, file, stamp: null, bytes: null }
  regularFile(initial)
  if (path.relative(file, fs.realpathSync.native(file))) throw new Error('文件路径包含链接或别名')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (process.platform !== 'win32' ? fs.constants.O_NOFOLLOW : 0))
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (statKey(initial) !== statKey(opened)) throw new Error('文件在读取期间发生变化')
    const bytes = Buffer.alloc(Number(opened.size))
    let offset = 0
    while (offset < bytes.length) {
      const size = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!size) throw new Error('文件在读取期间发生变化')
      offset += size
    }
    const final = stat(file)
    if (!final || statKey(final) !== statKey(opened) || checkpointDirectory(parent.path).key !== parent.key) {
      throw new Error('文件在读取期间发生变化')
    }
    return {
      parent, file, bytes,
      stamp: { id: identity(final), hash: checkpointHash(bytes), mode: Number(final.mode & 0o777n),
        mtime: String(final.mtimeNs), ctime: String(final.ctimeNs) }
    }
  } finally {
    fs.closeSync(fd)
  }
}

export function sameFileStamp(left: FileStamp | null, right: FileStamp | null) {
  return left === right || (!!left && !!right && left.id === right.id && left.hash === right.hash
    && left.mode === right.mode && left.mtime === right.mtime && left.ctime === right.ctime)
}

// Move only the selected file into a same-volume journal, then verify the moved
// bytes. Publishing via link is exclusive even if another writer creates the path.
export function publishCheckpointFile(root: string, name: string, expected: FileRead, before: Buffer | null,
  mode: number, assertCurrent: () => void) {
  const verify = () => {
    const current = readCheckpointFile(root, name)
    if (current.parent.key !== expected.parent.key || !sameFileStamp(current.stamp, expected.stamp)) {
      throw new Error('文件在恢复前发生变化')
    }
  }
  assertCurrent()
  verify()
  const journal = fs.mkdtempSync(path.join(expected.parent.path, '.agentdeck-checkpoint-'))
  const original = path.join(journal, 'original')
  const replacement = path.join(journal, 'replacement')
  const journalKey = checkpointDirectory(journal).key
  const verifyJournal = () => {
    if (checkpointDirectory(journal).key !== journalKey) throw new Error('恢复目录已发生变化')
  }
  let moved = false
  let captured: FileStamp | null = null
  let prepared: FileStamp | null = null
  let retain = false
  const verifyMoved = () => {
    if (moved && !sameFileStamp(captured, readCheckpointFile(journal, 'original').stamp)) {
      throw new Error('移入恢复目录后的原文件发生变化')
    }
  }
  try {
    if (before !== null) {
      assertCurrent()
      verifyJournal()
      fs.writeFileSync(replacement, before, { flag: 'wx', mode: 0o600 })
      assertCurrent()
      verifyJournal()
      fs.chmodSync(replacement, mode)
      prepared = readCheckpointFile(journal, 'replacement').stamp
      if (!prepared || prepared.hash !== checkpointHash(before)) throw new Error('恢复内容在写入期间发生变化')
    }
    if (expected.stamp) {
      assertCurrent()
      verify()
      verifyJournal()
      fs.renameSync(expected.file, original)
      moved = true
      captured = readCheckpointFile(journal, 'original').stamp
      // A rename itself can change ctime. Compare the moved inode and content.
      if (!captured || captured.id !== expected.stamp.id || captured.hash !== expected.stamp.hash
        || captured.mtime !== expected.stamp.mtime || captured.mode !== expected.stamp.mode) {
        throw new Error('文件在移入恢复目录期间发生变化')
      }
    }
    if (before !== null) {
      assertCurrent()
      verifyJournal()
      if (checkpointDirectory(expected.parent.path).key !== expected.parent.key) throw new Error('文件父目录已变化')
      verifyMoved()
      if (!sameFileStamp(prepared, readCheckpointFile(journal, 'replacement').stamp)) throw new Error('恢复内容在写入期间发生变化')
      fs.linkSync(replacement, expected.file)
    } else if (stat(expected.file)) {
      throw new Error('恢复期间已有其他写入者创建了文件')
    }
    verifyMoved()
  } catch (error) {
    if (moved) {
      try {
        verifyJournal()
        if (checkpointDirectory(expected.parent.path).key !== expected.parent.key) throw new Error('文件父目录已变化')
        // Compensation is exclusively a no-clobber reattachment of the moved inode.
        fs.linkSync(original, expected.file)
      } catch { retain = true }
    }
    if (retain) throw new Error(`工作区发生并发变化，原文件保存在 ${path.relative(root, original)}`)
    throw error
  } finally {
    if (!retain) {
      try {
        verifyJournal()
        for (const file of [replacement, original]) if (stat(file)) fs.unlinkSync(file)
        fs.rmdirSync(journal)
      } catch { /* Leave the journal and any original bytes intact. */ }
    }
  }
}
