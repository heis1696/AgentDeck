import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { sharedPathKey as key } from '../../shared/path-key'
import { runGitStream } from './exec'

export interface WorkspaceBinding {
  dir: string
  realDir: string
  commonDir: string
  identity: string
}

async function directoryId(dir: string): Promise<string> {
  const info = await stat(dir, { bigint: true })
  if (!info.isDirectory()) throw new Error('不是目录')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

export async function inspectWorkspace(dir: string): Promise<WorkspaceBinding | undefined> {
  if (!path.isAbsolute(dir) || /[\x00-\x1f]/.test(dir)) return
  try {
    const realDir = await realpath(dir)
    const identity = await directoryId(realDir)
    const probe = await runGitStream(realDir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { timeoutMs: 15000 })
    if (probe.cancelled || probe.truncated) return
    if (!probe.ok) {
      if (probe.code === 128 && /^fatal: not a git repository \(or /.test(probe.stderr)) {
        return { dir, realDir, commonDir: '', identity }
      }
      return
    }
    const paths = probe.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    if (paths.length !== 2 || !paths.every(item => path.isAbsolute(item))) return
    const [root, commonDir] = await Promise.all(paths.map(item => realpath(item)))
    if (key(commonDir) !== key(path.join(root, '.git'))) return
    return { dir, realDir, commonDir, identity: `${identity}/${await directoryId(commonDir)}` }
  } catch { return }
}

function matches(saved: WorkspaceBinding, current?: WorkspaceBinding): boolean {
  return !!current && key(saved.realDir) === key(current.realDir) && key(saved.commonDir) === key(current.commonDir)
    && saved.identity === current.identity
}

export class WorkspaceApprovals {
  private readonly records = new Map<string, WorkspaceBinding>()
  private readonly revoked = new Set<string>()
  constructor(private readonly file: string) {}

  async load() {
    let saved: unknown
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) } catch { return }
    if (!Array.isArray(saved)) return
    for (const entry of saved) {
      const dir = typeof entry === 'string' ? entry : entry?.dir
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\x00-\x1f]/.test(dir)) continue
      if (typeof entry !== 'string' && entry.realDir && typeof entry.commonDir === 'string' && matches(entry, await inspectWorkspace(dir))) {
        this.records.set(key(dir), entry)
      } else {
        this.revoked.add(key(dir))
      }
    }
  }

  private persist() {
    const temp = `${this.file}.${randomUUID()}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const entries = [...this.records.values(), ...[...this.revoked].map(dir => ({ dir, realDir: '', commonDir: '' }))]
      fs.writeFileSync(temp, JSON.stringify(entries, null, 2), { flag: 'wx', mode: 0o600 })
      fs.renameSync(temp, this.file)
    } catch {
      try { fs.unlinkSync(temp) } catch {}
    }
  }

  async approve(binding: WorkspaceBinding) {
    if (!matches(binding, await inspectWorkspace(binding.dir))) return false
    this.revoked.delete(key(binding.dir))
    this.records.set(key(binding.dir), binding)
    this.persist()
    return true
  }

  isRevoked(dir: string) { return this.revoked.has(key(dir)) }

  async list(requested?: string): Promise<string[]> {
    const dirs: string[] = []
    for (const record of [...this.records.values()]) {
      const id = key(record.dir)
      if (requested && id !== key(requested) && !id.startsWith(key(requested) + path.sep)
        && !key(requested).startsWith(id + path.sep) && key(record.commonDir) !== key(path.join(requested, '.git'))) continue
      const valid = matches(record, await inspectWorkspace(record.dir))
      if (this.records.get(id) !== record) continue
      if (valid) {
        dirs.push(record.dir)
        if (record.commonDir && key(record.dir) !== key(path.dirname(record.commonDir))) dirs.push(path.dirname(record.commonDir))
      }
      else {
        this.records.delete(id)
        this.revoked.add(id)
        this.persist()
      }
    }
    return dirs
  }
}
