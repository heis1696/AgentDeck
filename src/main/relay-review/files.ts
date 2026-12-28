import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../../shared/types'
import type { RelayArtifact, RelayArtifactNote, RelayArtifactRef } from '../../shared/relay-review'
import { atomicWriteJson } from '../persistence'
import { recordDigest } from '../relay-artifacts/records'
import { reviewWorkspace } from '../relay-discussion/context'
import { resolveSafeWorkspaceFile } from '../workspace-listing'
import { verifyWorktreeGeneration } from '../git/worktree-metadata'

function read(file: string, fallback: unknown): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw new Error('本地审阅数据读取失败，已保留原文件')
  }
}

/** No setting is inherited from a parent folder, a preset or another feature. */
export function reviewPolicy(dir: string, task: Task, change?: { policyRevision: string; outbound: boolean }) {
  const workspace = reviewWorkspace(task)
  if (!workspace || !path.isAbsolute(workspace) || task.privateCwd) {
    if (change) throw new Error('未绑定工作区')
    return { workspace, policyRevision: 'disabled', outbound: false }
  }
  const key = recordDigest(workspace)
  const file = path.join(dir, 'relay-discussion-policy', key + '.json')
  const raw = read(file, null) as { revision?: unknown; outbound?: unknown } | null
  const policyRevision = recordDigest([key, raw?.revision, raw?.outbound])
  let accessible = false
  try {
    fs.accessSync(workspace, fs.constants.R_OK)
    accessible = fs.statSync(workspace).isDirectory()
  } catch { /* no authorization when the workspace is no longer available */ }
  if (!change) return { workspace, policyRevision, outbound: accessible && raw?.outbound === true && typeof raw.revision === 'string' }
  if (!accessible && change.outbound) throw new Error('工作区不可访问')
  if (change.policyRevision !== policyRevision) throw new Error('工作区设置已变化，请重新打开')
  atomicWriteJson(file, { revision: randomUUID(), outbound: change.outbound })
  return reviewPolicy(dir, task)
}

type Saved = Omit<RelayArtifactNote, 'stale'>
function noteFile(dir: string, rootId: string) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(rootId)) throw new Error('无效的档案标识')
  return path.join(dir, 'tasks', rootId, 'relay-notes.json')
}

function notes(file: string): Saved[] {
  const rows = read(file, [])
  if (!Array.isArray(rows) || !rows.every(row => row && Number.isFinite(row.at) &&
    ['taskId', 'stageTaskId', 'id', 'title', 'version', 'artifactId', 'text'].every(key => typeof row[key] === 'string'))) {
    throw new Error('无法核对本地批注，已保留原文件')
  }
  return rows
}

export function stageNotes(dir: string, rootId: string, stageTaskId: string, items: RelayArtifact[]) {
  const live = new Map(items.map(item => [item.artifactId, item.version]))
  return notes(noteFile(dir, rootId)).filter(note => note.stageTaskId === stageTaskId)
    .map(note => ({ ...note, stale: live.get(note.artifactId) !== note.version }))
}

export function saveNote(dir: string, rootId: string, ref: RelayArtifactRef, id: string, text: string, title: string) {
  // Caller holds the task store transaction, which also serializes root deletion.
  const file = noteFile(dir, rootId)
  const all = notes(file)
  const previous = all.find(note => note.id === id)
  if (previous) {
    if (previous.version !== ref.version || previous.taskId !== ref.taskId || previous.artifactId !== ref.artifactId ||
      previous.stageTaskId !== ref.stageTaskId || previous.text !== text) throw new Error('批注编号已使用')
    return { ...previous, stale: false }
  }
  if (all.length >= 2000) throw new Error('该档案已保存 2000 条批注，无法继续添加')
  const note = { ...ref, id, title, text, at: Date.now() }
  atomicWriteJson(file, [...all, note])
  return { ...note, stale: false }
}

const MAX_IMAGE = 4 * 1024 * 1024
function raster(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (bytes.toString('latin1', 0, 2) === 'BM') return 'bmp'
  if (/^ftypavi[fs]$/.test(bytes.toString('latin1', 4, 12))) return 'avif'
}

export async function imageRoot(source: Task, current: Task) {
  if (!source.workdir || source.privateCwd || reviewWorkspace(source) !== reviewWorkspace(current)) return
  const wt = source.worktree
  if (!wt) return source.workdir
  if (!wt.generationId || wt.ownerTaskId !== source.id || !['active', 'retained'].includes(wt.cleanupStatus)) return
  try {
    if (!await verifyWorktreeGeneration(wt.repoDir, wt.path, wt.generationId, wt.branch)) return wt.path
  } catch { /* A reclaimed tree is never replaced with another task's directory. */ }
}

/** Only host-projected image references reach this reader. The same bytes
 * supply the content version and the displayed data, including after a refresh. */
export function imageEvidence(root: string | undefined, item: RelayArtifact, preview: boolean) {
  const missing = { version: recordDigest([item.version, 'missing']), gap: '截图不可用，请核对工作区、文件类型及大小（上限 4 MiB）' }
  if (!root || !path.isAbsolute(root) || !item.imagePath || /^[\\/]{2}/.test(item.imagePath)) return missing
  const rel = path.isAbsolute(item.imagePath) ? path.relative(root, item.imagePath) : item.imagePath
  if (rel.includes(':') || /(^|[\\/])(?:\.git|\.agentdeck-worktrees)(?:[\\/]|$)/i.test(rel)) return missing
  const file = resolveSafeWorkspaceFile(root, rel)
  if (!file.ok || file.stat.size > MAX_IMAGE || !file.stat.size) return missing
  try {
    const fd = fs.openSync(file.real, 'r')
    try {
      const before = fs.fstatSync(fd)
      if (before.ino !== file.stat.ino || before.dev !== file.stat.dev || before.size !== file.stat.size || !before.isFile()) return missing
      const bytes = Buffer.alloc(before.size)
      if (fs.readSync(fd, bytes, 0, before.size, 0) !== before.size) return missing
      const mime = raster(bytes)
      if (!mime || fs.fstatSync(fd).mtimeMs !== before.mtimeMs) return missing
      const version = createHash('sha256').update(item.version).update(bytes).digest('hex')
      return { version, imageDataUrl: preview ? 'data:image/' + mime + ';base64,' + bytes.toString('base64') : undefined }
    } finally { fs.closeSync(fd) }
  } catch { return missing }
}
