import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeGitOutput, type GitOutputEntry } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'

const MAX_ENTRIES = 200
const MAX_LOG_BYTES = 32 * 1024
const MAX_COMMAND_BYTES = 8 * 1024
const MAX_BACKUP_BYTES = 2 * 1024 * 1024
const MAX_BACKUPS = 30
const backupQueues = new Map<string, Promise<void>>()

function repoKey(repoDir: string): string {
  if (!repoDir.trim()) throw new Error('Repository directory is required')
  return sharedPathKey(path.resolve(repoDir))
}

function clipUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  return new StringDecoder('utf8').write(bytes.subarray(0, maxBytes))
}

function sanitizeLog(value: string, maxBytes: number): string {
  const sanitized = sanitizeGitOutput(value)
    .replace(/(https?:\/\/)([^\s/?#"'<>]*)/gi, (match, scheme: string, authority: string, offset: number, text: string) => {
      if (offset + match.length === text.length || /[@:]/.test(authority)) return `${scheme}***`
      return `${scheme}${authority}`
    })
    .replace(/(authorization\s*:\s*)[^\r\n]*/gi, '$1***')
    .replace(/(--(?:password|token|secret)(?:=|\s+))[^\s]+/gi, '$1***')
  return clipUtf8(sanitized, maxBytes)
}

async function ensureDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe backup directory')
}

export class GitOutput {
  private readonly root: string
  private readonly entries = new Map<string, GitOutputEntry[]>()
  private readonly listeners = new Set<(entry: GitOutputEntry) => void>()
  private disposed = false

  constructor(userData: string) {
    if (!userData.trim()) throw new Error('User data directory is required')
    this.root = path.resolve(userData, 'git-backups')
  }

  subscribe(callback: (entry: GitOutputEntry) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(callback)
    return () => { this.listeners.delete(callback) }
  }

  list(repoDir: string): GitOutputEntry[] {
    return (this.entries.get(repoKey(repoDir)) ?? []).map((entry) => ({ ...entry }))
  }

  record(entry: GitOutputEntry): void {
    if (this.disposed) return
    const key = repoKey(entry.repoDir)
    const clean: GitOutputEntry = {
      ...entry,
      cmd: sanitizeLog(entry.cmd, MAX_COMMAND_BYTES),
      stdout: sanitizeLog(entry.stdout, MAX_LOG_BYTES),
      stderr: sanitizeLog(entry.stderr, MAX_LOG_BYTES)
    }
    const current = this.entries.get(key) ?? []
    const index = current.findIndex((item) => item.id === clean.id)
    if (index < 0) current.push(clean)
    else current[index] = clean
    if (current.length > MAX_ENTRIES) current.splice(0, current.length - MAX_ENTRIES)
    this.entries.set(key, current)
    for (const listener of this.listeners) {
      try { listener({ ...clean }) } catch {}
    }
  }

  async backupDir(repoDir: string): Promise<string> {
    const hash = createHash('sha256').update(repoKey(repoDir)).digest('hex').slice(0, 8)
    const dir = path.join(this.root, hash)
    await ensureDirectory(this.root)
    await ensureDirectory(dir)
    return dir
  }

  async backup(repoDir: string, op: string, content: string | Buffer): Promise<string> {
    if (Buffer.byteLength(content) > MAX_BACKUP_BYTES) throw new Error('Git backup exceeds 2 MB')
    const key = `${sharedPathKey(this.root)}\0${repoKey(repoDir)}`
    const previous = backupQueues.get(key) ?? Promise.resolve()
    const result = previous.then(async () => {
      const dir = await this.backupDir(repoDir)
      const safeOp = op.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'backup'
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = path.join(dir, `${timestamp}-${randomBytes(8).toString('hex')}-${safeOp}.patch`)
      const handle = await open(file, 'wx', 0o600)
      let written = false
      try {
        await handle.writeFile(content)
        await handle.sync()
        await handle.close()
        written = true
      } finally {
        if (!written) {
          await handle.close().catch(() => {})
          await unlink(file).catch(() => {})
        }
      }
      const items = (await readdir(dir, { withFileTypes: true }))
        .filter((item) => item.isFile() && item.name.endsWith('.patch'))
      const files = await Promise.all(items.map(async (item) => {
        const filePath = path.join(dir, item.name)
        return { filePath, modified: (await stat(filePath)).mtimeMs }
      }))
      files.sort((left, right) => left.modified - right.modified || left.filePath.localeCompare(right.filePath))
      let excess = files.length - MAX_BACKUPS
      for (const item of files) {
        if (excess <= 0) break
        if (item.filePath === file) continue
        await unlink(item.filePath)
        excess--
      }
      return file
    })
    const settled = result.then(() => {}, () => {})
    backupQueues.set(key, settled)
    void settled.then(() => {
      if (backupQueues.get(key) === settled) backupQueues.delete(key)
    })
    return result
  }

  dispose(): void {
    this.disposed = true
    this.entries.clear()
    this.listeners.clear()
  }
}
