// 仓库规模估算与据此推导的建树/git 操作超时、检出进度监视和并行检出参数。
import os from 'node:os'
import path from 'node:path'
import type { WorktreeBuildMonitorContext, WorktreeBuildController } from '../execution/worktree-build-monitor'
import { readOnlyGitEnv, runGitWithLockRetry } from './exec'
import type { GitCheckoutProgress, GitProgressWatchOptions } from './exec'
import { worktreePathKey } from './paths'
import { repositoryRoot } from './repo'

/** 大仓阈值（HEAD 追踪+未跟踪文件总数 ≥ 此值）：启用延迟检出集成树、重检出串行门与更短空闲池 TTL */
export const WORKTREE_LARGE_REPO_FILE_THRESHOLD = 10_000

/** 大仓体量阈值（HEAD 追踪文件总字节 ≥ 2 GiB）：低文件数大二进制仓同样按大仓处理 */
export const WORKTREE_LARGE_REPO_BYTES_THRESHOLD = 2 * 1024 * 1024 * 1024

// ---- worktree add 超时自适应（规模档位） ----

/** worktree add 超时自适应：完整 checkout 耗时随仓库文件数与总字节体量共同放大——那台
 *  10.4 万文件 / 88.4 GiB Unity 仓（7300+ 大纹理）在 NVMe SLC 缓存耗尽后持续写入仅 ~3.5-4.5 GiB/min，
 *  单看文件数的 960s（16 分钟）档位仍会在 87% 进度处击穿成 locked=initializing 残尸。
 *  文件数维度：60s 基线 + 每 1 万文件 +90s；体量维度：60s 基线 + 每 1 GiB +20s（取两者较大值），
 *  基础档位上限封顶 30 分钟；配合进度活性看门狗（有单调 `Updating files:` 推进时可平滑续期至 60 分钟，
 *  无进展停滞 3 分钟才击杀），createWorktree 与集成/合并链路的建树共用；其他 git 调用不动。 */
export const WORKTREE_ADD_BASE_TIMEOUT_MS = 60_000
export const WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS = 90_000
export const WORKTREE_ADD_TIMEOUT_PER_GIB_MS = 20_000
export const WORKTREE_ADD_MAX_TIMEOUT_MS = 30 * 60_000

/** 检出进度活性看门狗：超过基础超时后连续无单调进度推进的停滞判定窗口（3 分钟） */
export const WORKTREE_ADD_PROGRESS_STALL_MS = 180_000

/** 检出进度活性看门狗：有持续单调进展时允许延长的绝对硬封顶（60 分钟） */
export const WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS = 60 * 60_000

/** 每仓库文件计数缓存 TTL：派单重试/连续派单不重复 ls-files 数一遍 */
export const WORKTREE_FILE_COUNT_TTL_MS = 10 * 60_000

export function worktreeAddTimeoutFor(fileCount: number, totalBytes = 0): number {
  // 每**满** 1 万文件加一档（floor）：几十个文件的小仓不吃 90s 额外加档，维持基线
  const fileTiers = Math.floor(Math.max(0, fileCount) / 10_000)
  const byFiles = WORKTREE_ADD_BASE_TIMEOUT_MS + fileTiers * WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS
  const gibTiers = Math.floor(Math.max(0, totalBytes) / (1024 * 1024 * 1024))
  const byBytes = gibTiers > 0
    ? WORKTREE_ADD_BASE_TIMEOUT_MS + gibTiers * WORKTREE_ADD_TIMEOUT_PER_GIB_MS
    : WORKTREE_ADD_BASE_TIMEOUT_MS
  return Math.min(Math.max(byFiles, byBytes), WORKTREE_ADD_MAX_TIMEOUT_MS)
}

export function checkoutProgressWatch(
  baseTimeoutMs: number,
  enabled: boolean,
  onProgress?: (progress: GitCheckoutProgress) => void,
  extra?: { monitor?: WorktreeBuildMonitorContext; controller?: WorktreeBuildController; phaseLabel?: string }
): GitProgressWatchOptions | undefined {
  if (!enabled && !extra?.controller && !extra?.monitor) return undefined
  return {
    maxTimeoutMs: Math.max(baseTimeoutMs, WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS),
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    ...(onProgress ? { onProgress } : {}),
    ...(!enabled ? { fixedTimeout: true } : {}),
    ...(extra?.monitor ? { monitor: extra.monitor } : {}),
    ...(extra?.controller ? { controller: extra.controller } : {}),
    ...(extra?.phaseLabel ? { phaseLabel: extra.phaseLabel } : {})
  }
}

// ---- worktree 检出并行化（大仓建树提速） ----

/** 检出并行 worker 配置（git checkout.workers）：worktree add 内部检出、池化复用的
 *  switch/reset 差异重写同走 unpack_trees 并行通道，海量小文件仓（Unity 8 万文件）收益
 *  最明显。默认按 CPU 取保守档（≥2 才启用：8 核→2、16 核→4，封顶 4），机械盘/网络盘
 *  可能负优化——AGENTDECK_CHECKOUT_WORKERS=<n> 显式覆盖（≤1 或非法值 = 关闭，回退 git
 *  顺序检出）。超时树杀不受影响：checkout--worker 是 git 子进程，taskkill /T 按树可达。 */
export const WORKTREE_CHECKOUT_WORKERS_ENV = 'AGENTDECK_CHECKOUT_WORKERS'

export function checkoutWorkersArgs(cpus = os.cpus().length, env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[WORKTREE_CHECKOUT_WORKERS_ENV]
  const workers = raw === undefined ? Math.min(4, Math.floor(cpus / 4)) : Number.parseInt(raw, 10)
  return Number.isFinite(workers) && workers > 1 ? ['-c', `checkout.workers=${workers}`] : []
}

export interface LargeRepoHint {
  repoDir: string
  fileCount: number
  /** HEAD 追踪文件总字节数（ls-tree -r -l 估算；无法获取或空提交时省略） */
  totalBytes?: number
  topDirs: Array<{ dir: string; files: number; bytes?: number }>
}

export function gitOpTimeoutFor(fileCount: number, kind: 'status' | 'merge' | 'remove', totalBytes = 0): number {
  const tiers = Math.floor(Math.max(0, fileCount) / 10_000)
  const gibTiers = Math.floor(Math.max(0, totalBytes) / (1024 * 1024 * 1024))
  if (kind === 'status') return Math.min(30_000 + tiers * 15_000, 5 * 60_000)
  if (kind === 'merge') {
    const byFiles = 60_000 + tiers * 30_000
    const byBytes = gibTiers > 0 ? 60_000 + gibTiers * 5_000 : 60_000
    return Math.min(Math.max(byFiles, byBytes), gibTiers > 0 ? 15 * 60_000 : 10 * 60_000)
  }
  const byFiles = 60_000 + tiers * 45_000
  const byBytes = gibTiers > 0 ? 60_000 + gibTiers * 10_000 : 60_000
  return Math.min(Math.max(byFiles, byBytes), gibTiers > 0 ? 20 * 60_000 : 15 * 60_000)
}

export function isLargeRepoScale(fileCount: number, totalBytes = 0): boolean {
  return fileCount >= WORKTREE_LARGE_REPO_FILE_THRESHOLD || totalBytes >= WORKTREE_LARGE_REPO_BYTES_THRESHOLD
}

interface WorktreeScaleCacheEntry {
  count: number
  totalBytes?: number
  at: number
  topDirs?: Array<{ dir: string; files: number; bytes?: number }>
}

const worktreeFileCountCache = new Map<string, WorktreeScaleCacheEntry>()
const worktreeFileCountInFlight = new Map<string, Promise<{ count: number; totalBytes?: number; topDirs: Array<{ dir: string; files: number; bytes?: number }> } | null>>()

/** 测试/故障排查出口：清空每仓计数缓存 */
export function clearWorktreeFileCountCache(): void {
  worktreeFileCountCache.clear()
  worktreeFileCountInFlight.clear()
}

function parseLsTreeSizes(lsTreeStdout: string): { totalBytes: number; prefixBytes: Map<string, number> } {
  let totalBytes = 0
  const prefixBytes = new Map<string, number>()
  if (!lsTreeStdout) return { totalBytes, prefixBytes }
  for (const entry of lsTreeStdout.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const space = entry.lastIndexOf(' ', tab - 1)
    if (space < 0) continue
    const size = Number.parseInt(entry.slice(space + 1, tab), 10)
    if (!Number.isFinite(size) || size <= 0) continue
    totalBytes += size
    const rel = entry.slice(tab + 1)
    const parts = rel.split('/')
    if (parts.length < 2) continue
    let prefix = ''
    const maxDepth = Math.min(3, parts.length - 1)
    for (let depth = 0; depth < maxDepth; depth++) {
      prefix = prefix ? `${prefix}/${parts[depth]}` : parts[depth]
      prefixBytes.set(prefix, (prefixBytes.get(prefix) ?? 0) + size)
    }
  }
  return { totalBytes, prefixBytes }
}

function computeTopDirsFromTracked(
  trackedStdout: string,
  totalTracked: number,
  prefixBytes?: Map<string, number>
): Array<{ dir: string; files: number; bytes?: number }> {
  if (!totalTracked) return []
  const prefixCounts = new Map<string, number>()
  const childrenByParent = new Map<string, Set<string>>()
  for (const rel of trackedStdout.split('\0')) {
    if (!rel) continue
    const parts = rel.split('/')
    if (parts.length < 2) continue
    let prefix = ''
    const maxDepth = Math.min(3, parts.length - 1)
    for (let depth = 0; depth < maxDepth; depth++) {
      const next = prefix ? `${prefix}/${parts[depth]}` : parts[depth]
      prefixCounts.set(next, (prefixCounts.get(next) ?? 0) + 1)
      let children = childrenByParent.get(prefix)
      if (!children) {
        children = new Set<string>()
        childrenByParent.set(prefix, children)
      }
      children.add(next)
      prefix = next
    }
  }
  const drillThreshold = Math.max(2_000, Math.floor(totalTracked * 0.35))
  const collected: Array<{ dir: string; files: number; bytes?: number }> = []
  const visit = (parent: string, depth: number) => {
    const children = childrenByParent.get(parent)
    if (!children) return
    for (const child of children) {
      const files = prefixCounts.get(child) ?? 0
      const grandChildren = childrenByParent.get(child)
      if (depth < 3 && files >= drillThreshold && grandChildren && grandChildren.size > 1) {
        visit(child, depth + 1)
      } else {
        const bytes = prefixBytes?.get(child)
        collected.push({ dir: child, files, ...(bytes && bytes > 0 ? { bytes } : {}) })
      }
    }
  }
  visit('', 1)
  return collected.sort((a, b) => b.files - a.files || (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, 8)
}

async function estimateWorktreeFileCountDetailed(
  workdir: string
): Promise<{ count: number; totalBytes?: number; topDirs: Array<{ dir: string; files: number; bytes?: number }> } | null> {
  const root = (await repositoryRoot(workdir)) ?? workdir
  const key = worktreePathKey(root)
  const inflight = worktreeFileCountInFlight.get(key)
  if (inflight) return inflight
  const promise = (async () => {
    const roEnv = readOnlyGitEnv()
    const [tracked, untracked, treeSizes] = await Promise.all([
      runGitWithLockRetry(root, ['ls-files', '-z'], 30_000, roEnv, true),
      runGitWithLockRetry(root, ['ls-files', '--others', '--exclude-standard', '-z'], 30_000, roEnv, true),
      runGitWithLockRetry(root, ['ls-tree', '-r', '-l', '-z', 'HEAD'], 30_000, roEnv, true)
    ])
    if (!tracked.ok) return null
    const trackedCount = tracked.stdout.split('\0').filter(Boolean).length
    const untrackedCount = untracked.ok ? untracked.stdout.split('\0').filter(Boolean).length : 0
    const parsedSizes = treeSizes.ok ? parseLsTreeSizes(treeSizes.stdout) : undefined
    return {
      count: trackedCount + untrackedCount,
      ...(parsedSizes && parsedSizes.totalBytes > 0 ? { totalBytes: parsedSizes.totalBytes } : {}),
      topDirs: computeTopDirsFromTracked(tracked.stdout, trackedCount, parsedSizes?.prefixBytes)
    }
  })().finally(() => {
    worktreeFileCountInFlight.delete(key)
  })
  worktreeFileCountInFlight.set(key, promise)
  return promise
}

/** 建树体量估计：ls-files 计数（已跟踪 + 可回放未跟踪，即 ignore 掉的依赖目录不计）。
 *  调用目录先经 repositoryRoot() 归一到仓库根：领队 workdir 可能指在仓库子目录上，
 *  ls-files 从子目录数只见子目录文件 → 低估 → 60s 基线撞大仓超时（子目录调用与根调用
 *  必须同值）。走树杀通道：execFile 默认 1MB maxBuffer 装不下大仓全量 ls-files 输出。
 *  计数全失败返回 null（调用方回落 60s 基线，不缓存失败值）；仅未跟踪盘点失败按已跟踪计。 */
export async function estimateWorktreeFileCount(workdir: string): Promise<number | null> {
  const detailed = await estimateWorktreeFileCountDetailed(workdir)
  return detailed ? detailed.count : null
}

/** 解析 worktree add 超时：TTL 内吃缓存，否则计数并缓存（注入的估计器同样走缓存，供 smoke 断言）。
 *  计数起点与缓存键都先归一到仓库根：否则子目录调用的低值会以根为键缓存 10 分钟，
 *  重派继续撞超时——归一后子目录调用与根调用同键同值。缓存键再走 worktreePathKey
 *  折叠别名：同一仓库按别名写法调用必须命中同一份缓存，绝不重复计数。 */
export async function planWorktreeAddTimeout(
  repoRoot: string,
  countFrom: string,
  injected?: (repoRoot: string) => Promise<number>
): Promise<{ timeoutMs: number; fileCount?: number; totalBytes?: number }> {
  const root = (await repositoryRoot(countFrom || repoRoot)) ?? path.resolve(repoRoot)
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) {
    return {
      timeoutMs: worktreeAddTimeoutFor(hit.count, hit.totalBytes),
      fileCount: hit.count,
      ...(hit.totalBytes !== undefined ? { totalBytes: hit.totalBytes } : {})
    }
  }
  if (injected) {
    const count = await injected(path.resolve(root))
    if (count === null) return { timeoutMs: worktreeAddTimeoutFor(0) }
    worktreeFileCountCache.set(key, { count, at: now })
    return { timeoutMs: worktreeAddTimeoutFor(count), fileCount: count }
  }
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return { timeoutMs: worktreeAddTimeoutFor(0) }
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return {
    timeoutMs: worktreeAddTimeoutFor(detailed.count, detailed.totalBytes),
    fileCount: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {})
  }
}

export async function planGitOpTimeout(workdir: string, kind: 'status' | 'merge' | 'remove'): Promise<number> {
  const root = await repositoryRoot(workdir)
  if (!root) return gitOpTimeoutFor(0, kind)
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) return gitOpTimeoutFor(hit.count, kind, hit.totalBytes)
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return gitOpTimeoutFor(0, kind)
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return gitOpTimeoutFor(detailed.count, kind, detailed.totalBytes)
}

export async function isLargeRepo(workdir: string): Promise<boolean> {
  if (!workdir) return false
  const root = await repositoryRoot(workdir)
  if (!root) return false
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) {
    return isLargeRepoScale(hit.count, hit.totalBytes)
  }
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return false
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return isLargeRepoScale(detailed.count, detailed.totalBytes)
}

export async function inspectLargeRepoHint(workdir: string): Promise<LargeRepoHint | null> {
  if (!workdir) return null
  const root = await repositoryRoot(workdir)
  if (!root) return null
  const key = worktreePathKey(root)
  const now = Date.now()
  let hit = worktreeFileCountCache.get(key)
  if (!hit || now - hit.at >= WORKTREE_FILE_COUNT_TTL_MS) {
    const detailed = await estimateWorktreeFileCountDetailed(root)
    if (!detailed) return null
    hit = {
      count: detailed.count,
      ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
      at: now,
      topDirs: detailed.topDirs
    }
    worktreeFileCountCache.set(key, hit)
  } else if (isLargeRepoScale(hit.count, hit.totalBytes) && hit.topDirs === undefined) {
    const detailed = await estimateWorktreeFileCountDetailed(root)
    hit = {
      ...hit,
      ...(detailed?.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
      topDirs: detailed?.topDirs ?? []
    }
    worktreeFileCountCache.set(key, hit)
  }
  if (!isLargeRepoScale(hit.count, hit.totalBytes)) return null
  return {
    repoDir: root,
    fileCount: hit.count,
    ...(hit.totalBytes !== undefined ? { totalBytes: hit.totalBytes } : {}),
    topDirs: hit.topDirs ?? []
  }
}
