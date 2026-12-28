// 托管目录布局、路径键与路径等价判定，以及运行时系统目录的忽略规则。
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_WORKTREE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const WORKTREE_METADATA_DIR = '.metadata'
export const MANAGED_BRANCH_PREFIX = 'agentdeck/'

/** 建树超时残尸（locked=initializing 且无代际/侧车）最小静默年龄（5 分钟）：防误清仍在启动中的建树 */
export const WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS = 5 * 60 * 1000

/** 运行时系统目录：领队/子单工作区里的委派 sidecar，回放与 status 视角都不该看见它们。
 *  统一走 info/exclude 忽略（不改 tracked 文件，零污染），代码里再做一层路径过滤兜底。 */
export const SYSTEM_SIDECAR_DIRS = ['.agentdeck-worktrees', '.agentdeck-reports'] as const

/** 把系统目录追加进 gitdir 的 info/exclude；幂等，只追加缺失项。
 *  判定按行拆分后整行精确匹配（子串判定会把 .agentdeck-reports-old 误认成
 *  .agentdeck-reports 已存在而跳过追加）；追加失败 warn 不静默。 */
export function appendGitExcludes(gitDir: string, entries: readonly string[]) {
  const excludeFile = path.join(gitDir, 'info', 'exclude')
  try {
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : ''
    const lines = new Set(cur.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    const missing = entries.filter((entry) => !lines.has(`${entry}/`))
    if (missing.length) fs.appendFileSync(excludeFile, '\n' + missing.map((entry) => `${entry}/\n`).join(''))
  } catch (err) {
    console.warn(`[git] info/exclude 追加失败（${excludeFile}），系统目录可能污染 git status：`, err)
  }
}

export function resolveWorktreeGitDirSync(wtPath: string): string | null {
  try {
    const dotGit = path.join(wtPath, '.git')
    const stat = fs.statSync(dotGit)
    if (stat.isDirectory()) return dotGit
    if (!stat.isFile()) return null
    const raw = fs.readFileSync(dotGit, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(raw)
    if (!match?.[1]) return null
    return path.resolve(wtPath, match[1].trim())
  } catch {
    return null
  }
}

export function managedRoot(repoDir: string) {
  return path.join(repoDir, '.agentdeck-worktrees')
}

export function metadataRoot(repoDir: string) {
  return path.join(managedRoot(repoDir), WORKTREE_METADATA_DIR)
}

export function metadataFile(repoDir: string, name: string) {
  return path.join(metadataRoot(repoDir), `${name}.json`)
}

export function isWithin(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export function validWorktreeName(name: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== WORKTREE_METADATA_DIR
}

/** 路径键统一规范化：与 sameWorktreePath 同一套等价判定（resolve + Windows 大小写折叠）。
 *  锁键/池键/池成员检查必须与路径等价判定同源——否则同一棵树按大小写/盘符别名两种
 *  写法会拿到两把锁、两份池登记，互斥失效、池成员检查漏命中（fix：路径键专项）。
 *  导出给 store/delegate/runner/ipc 等模块复用：路径键与等价判定全库只此一份实现。 */
export function worktreePathKey(candidate: string): string {
  const resolved = path.resolve(candidate)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Windows 路径别名（大小写/盘符拼写差异）下的同一路径等价判定；POSIX 退化为字面量相等。 */
export function sameWorktreePath(left: string, right: string): boolean {
  return worktreePathKey(left) === worktreePathKey(right)
}

/** 路径集合按 worktreePathKey 折叠去重：同一目录的别名写法只留一个元素，且保留首个
 *  解析写法供真实文件系统调用（POSIX 上退化为 resolve 去重，行为不变）。启动/手动
 *  清扫的仓库集合等遍历入口共用：否则同一仓库的别名写法会重复清扫、并发重扫同一现场。 */
export function uniquePathsByKey(dirs: Iterable<string | undefined | null>): string[] {
  const unique = new Map<string, string>()
  for (const dir of dirs) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    const key = worktreePathKey(resolved)
    if (!unique.has(key)) unique.set(key, resolved)
  }
  return [...unique.values()]
}
