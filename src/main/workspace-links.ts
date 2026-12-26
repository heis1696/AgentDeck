// 聊天正文里的文件引用核实：只有磁盘上真实存在的文件才允许渲染成链接。
// agent 常写裸文件名（tokens.css）、省略前缀的路径（prompts/forge.ts）或已回收工作树的绝对路径，
// 这里按「原路径 → 去掉工作树前缀 → 文件索引后缀唯一匹配」依次解析；同名多份时不猜，按未命中处理。
import fs from 'node:fs'
import path from 'node:path'
import type { WorkspaceFileLink } from '../shared/contracts'
import { probeGitRepository, runGit } from './git'
import { resolveSafeWorkspaceFile, SKIP_DIRS } from './workspace-listing'

/** 单次核实的路径上限（渲染端按此分批） */
export const WORKSPACE_LINK_BATCH = 200
const INDEX_TTL_MS = 2000
const INDEX_CACHE_MAX = 8
const WALK_CAP = 20_000
const MANAGED_DIR = '.agentdeck-worktrees'

interface FileIndex { names: Map<string, string[]>; /** 工作目录在仓库内的前缀（带尾部斜杠），根目录为空串 */ prefix: string }
/** at = 建好的时刻；仍在构建时为 undefined，不参与过期判断 */
const indexes = new Map<string, { started: number; at?: number; value: Promise<FileIndex | null> }>()

function indexOf(files: string[], prefix = ''): FileIndex {
  const index = new Map<string, string[]>()
  for (const file of files) {
    const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase()
    const list = index.get(name)
    if (list) list.push(file)
    else index.set(name, [file])
  }
  return { names: index, prefix }
}

/** 非 git 目录的有界遍历；超过上限或有目录读不了时返回 null——索引不完整就无法断言「唯一」 */
async function walk(base: string): Promise<string[] | null> {
  const files: string[] = []
  const queue = ['']
  let seen = 0
  while (queue.length) {
    const dir = queue.shift()!
    let entries: fs.Dirent[]
    try { entries = await fs.promises.readdir(path.join(base, dir), { withFileTypes: true }) } catch (error) {
      if (dir && (error as NodeJS.ErrnoException).code === 'ENOENT') continue // 遍历途中被删除
      return null
    }
    for (const entry of entries) {
      if (++seen > WALK_CAP) return null
      const rel = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) queue.push(rel) }
      else if (entry.isFile()) files.push(rel)
    }
  }
  return files
}

async function buildIndex(base: string): Promise<FileIndex | null> {
  // killTree 通道走 spawn，不受 execFile 1MB maxBuffer 限制（大仓 ls-files 会超）
  const listed = await runGit(base, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 15000, undefined, true)
  if (listed.ok) {
    const prefix = await runGit(base, ['rev-parse', '--show-prefix'])
    return indexOf([...new Set(listed.stdout.split('\0').filter(Boolean))], prefix.ok ? prefix.stdout.trim() : '')
  }
  // 只有确认不是 git 目录才改用遍历；超时、权限等失败时放弃模糊匹配
  if ((await probeGitRepository(base)).status !== 'not-repo') return null
  const files = await walk(base)
  return files && indexOf(files)
}

function fileIndex(base: string, fresh: boolean): Promise<FileIndex | null> {
  const cached = indexes.get(base)
  if (cached && (fresh ? Date.now() - cached.started < 100 : cached.at === undefined || Date.now() - cached.at < INDEX_TTL_MS)) return cached.value
  const entry: { started: number; at?: number; value: Promise<FileIndex | null> } = {
    started: Date.now(),
    value: buildIndex(base).catch(() => null).then((index) => { entry.at = Date.now(); return index })
  }
  const { value } = entry
  indexes.delete(base)
  indexes.set(base, entry)
  if (indexes.size > INDEX_CACHE_MAX) indexes.delete(indexes.keys().next().value!)
  return value
}

/** 工作树目录已被删除时退回所属主仓库 */
export function linkBaseDir(workdir: string): string | null {
  const isDir = (dir: string) => { try { return fs.statSync(dir).isDirectory() } catch { return false } }
  if (isDir(workdir)) return workdir
  const segments = path.resolve(workdir).split(path.sep)
  const at = segments.lastIndexOf(MANAGED_DIR)
  if (at <= 0) return null
  const repo = segments.slice(0, at).join(path.sep)
  return isDir(repo) ? repo : null
}

/** 工作树已归池或移除：目录里是残留内容，随时会被别的任务复用，不能当作原任务的文件 */
function treeReclaimed(base: string, name: string): boolean {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(base, MANAGED_DIR, '.metadata', `${name}.json`), 'utf8')) as { cleanupStatus?: string }
    return meta.cleanupStatus === 'pooled' || meta.cleanupStatus === 'removed'
  } catch { return false }
}

/** 逐条核实 files，返回与输入等长的结果；null = 不存在、不唯一或越界，调用方应按普通文字展示。
 *  fresh = 不使用请求之前建好的索引（点击、回合推进后的复核） */
export async function resolveWorkspaceLinks(workdir: string, files: string[], fresh = false): Promise<Array<WorkspaceFileLink | null>> {
  const base = linkBaseDir(workdir)
  if (!base) return files.map(() => null)
  const exact = (file: string): WorkspaceFileLink | null => {
    const found = resolveSafeWorkspaceFile(base, file)
    return found.ok ? { workdir: base, path: found.rel } : null
  }
  let shared: Promise<FileIndex | null> | undefined
  return Promise.all(files.map(async (file) => {
    const segments = file.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.')
    if (!segments.length || file.includes(':')) return null
    if (segments[0] === MANAGED_DIR) {
      // 其他工作树的路径：树已回收时只认主仓库同一位置的文件，不做模糊匹配
      const direct = segments.length > 2 && !treeReclaimed(base, segments[1]) ? exact(file) : null
      return direct ?? (segments.length > 2 ? exact(segments.slice(2).join('/')) : null)
    }
    const direct = resolveSafeWorkspaceFile(base, file)
    if (direct.ok) return { workdir: base, path: direct.rel }
    // 只有确实缺失才继续找；越界、绝对路径、目录等一律不改写成别的文件
    if (direct.code !== 'missing' || /[*?<>|"]/.test(file)) return null
    const index = await (shared ??= fileIndex(base, fresh))
    const wanted = segments.join('/')
    if (index?.prefix && wanted.startsWith(index.prefix)) {
      const own = exact(wanted.slice(index.prefix.length))
      if (own) return own
    }
    const suffix = `/${segments.join('/')}`
    const same = index?.names.get(segments[segments.length - 1].toLowerCase()) ?? []
    let hits = same.filter((item) => `/${item}`.endsWith(suffix))
    if (!hits.length) hits = same.filter((item) => `/${item}`.toLowerCase().endsWith(suffix.toLowerCase()))
    // 索引含已删除但未提交的文件，逐个回查磁盘后再判断是否唯一
    const alive = hits.slice(0, 50).map(exact).filter((item) => item !== null)
    return hits.length <= 50 && alive.length === 1 ? alive[0] : null
  }))
}
