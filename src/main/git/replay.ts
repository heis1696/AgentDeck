// 子单基线回放：把领队未提交增量移植进子单工作树。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { repoProbeEnv, runGitWithLockRetry, gitError, lockConflictSuffix, runGit, AGENT_GIT_IDENTITY } from './exec'
import type { GitCommandResult } from './exec'
import { SYSTEM_SIDECAR_DIRS, sameWorktreePath, metadataFile } from './paths'
import { probeCurrentBranch } from './repo'
import { resolveManagedWorktree, readMetadataFile, verifyWorktreeGeneration, updateMetadata } from './worktree-metadata'
import { pathEntryExists } from './worktree-add'
import { runChildApplyGit, rollbackChildReplay } from './replay-apply'

// ---- 子单基线回放（B：领队未提交增量进子单，multica「工作区即状态」不变量的移植） ----

/** 回放增量体量闸：文件数与总体积上限（对齐 multica 的 untracked replayable 检查） */
export const REPLAY_MAX_FILES = 2000
export const REPLAY_MAX_BYTES = 200 * 1024 * 1024

export interface BaselineReplayResult {
  /** applied = 已回放并改写子分支基线；skipped = 领队无未提交增量（零开销路径）；
   *  refused = 采集/应用失败或体量超限（调用方具名拒建单，不静默） */
  status: 'applied' | 'skipped' | 'refused'
  /** applied 时的回放提交（子分支新 tip，digest/集成以它为基线） */
  commitSha: string
  /** 回放增量文件数（已跟踪改动 + 未跟踪；UI 说明「含领队回放基线 N 文件」用） */
  files: number
  /** 计入体量闸的新增 blob 总字节（未跟踪文件及发生变化的原暂存新增文件） */
  bytes: number
  reason: string
  /** true = 回放期间检测到非预期并发提交或代际变化，已 fail-closed 保留工作树与分支现场（调用方严禁 force 强删） */
  scenePreserved?: boolean
}

export interface BaselineReplayTestHooks {
  postSoftResetStatusResult?: (result: GitCommandResult) => GitCommandResult
}

export interface BaselineReplayOptions {
  /** 子单稀疏检出的生效范围（cone 目录前缀；调用方仅在建树侧 applied 时传入）：
   *  §6.3 关键点——范围外路径在稀疏树里带 skip-worktree 位，回放增量触达时 cherry-pick
   *  会留「index 已改、工作树未物化」暗坑；回放前把增量触达目录与范围取并集重设 cone。
   *  缺省（全量单）不进并集路径，行为零变化。 */
  sparseDirs?: string[]
  /** 建树返回的独立出生归属凭据（托管路径必传，I16）：
   *  回放首个子侧写操作（含 sparse-checkout set）与每一次 CAS 前严格按出生凭据核验，
   *  绝不从现场已切走的分支或篡改后的 sidecar 反向生成授权。 */
  expectedWorktree?: {
    repoDir: string
    branch: string
    generationId: string
    ownerTaskId: string
  }
}

/** §6.3 回放并集：增量触达路径里稀疏范围未覆盖的部分，取所在目录（cone 目录前缀）补进
 *  范围——返回并集后的完整 cone 清单（sparse-checkout set 语义是整体替换，必须传全量）；
 *  全部已覆盖时返回 undefined（不重设）。覆盖判定：根文件 cone 恒物化；路径在范围目录内、
 *  或所在目录是某范围目录的祖先（cone 模式把祖先目录的直接文件恒物化）都算已覆盖。 */
function sparseUnionDirs(changedRelPaths: Iterable<string>, sparseDirs: string[]): string[] | undefined {
  const additions = new Set<string>()
  for (const rel of changedRelPaths) {
    const cut = rel.lastIndexOf('/')
    if (cut < 0) continue
    const dir = rel.slice(0, cut)
    if (sparseDirs.some((d) => dir === d || dir.startsWith(`${d}/`) || d.startsWith(`${dir}/`))) continue
    additions.add(dir)
  }
  if (!additions.size) return undefined
  return [...new Set([...sparseDirs, ...additions])]
}

const replayRefused = (reason: string, scenePreserved = false): BaselineReplayResult => ({
  status: 'refused',
  commitSha: '',
  files: 0,
  bytes: 0,
  reason,
  ...(scenePreserved ? { scenePreserved: true } : {})
})
const replaySkipped = (reason: string): BaselineReplayResult => ({ status: 'skipped', commitSha: '', files: 0, bytes: 0, reason })

function splitUntracked(stdout: string): string[] {
  return stdout.split('\0').filter(Boolean).filter((rel) => !SYSTEM_SIDECAR_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`) || rel.startsWith(`${dir}\\`)))
}

function replayParentIssue(workdir: string, rel: string, allowMissing: boolean): string | undefined {
  const components = rel.split('/')
  if (components.some((component) => !component || component === '.' || component === '..')) return `回放路径格式异常（${rel}），拒绝回放`
  let parent = workdir
  for (const component of components.slice(0, -1)) {
    parent = path.join(parent, component)
    let info: fs.Stats
    try { info = fs.lstatSync(parent) }
    catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return `无法核验回放路径父目录（${rel}），拒绝回放`
    }
    if (info.isSymbolicLink()) return `回放增量含软链父目录（${rel}），拒绝回放`
    if (!info.isDirectory()) return `回放路径父级不是目录（${rel}），拒绝回放`
  }
  return undefined
}

function pathspecExcludes(): string[] {
  // glob 形态：直接点名被忽略目录本身会触发 git 的 ignored-paths 报错（exit 1），
  // glob 深度形态不会——与 multica 的 snapshot excludes 同一写法
  return SYSTEM_SIDECAR_DIRS.flatMap((dir) => [`:(exclude,glob)**/${dir}/**`])
}

function gitBlobSizes(workdir: string, objectIds: string[], env: NodeJS.ProcessEnv): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', workdir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      { timeout: 30000, windowsHide: true, env }, (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? error?.message ?? ''), code: !error ? 0 : typeof error.code === 'number' ? error.code : -1 })
      })
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${objectIds.join('\n')}\n`)
  })
}

/**
 * 把领队工作区的未提交增量（已跟踪改动 + 未提交文件）回放进刚建好的子 worktree：
 * 私有临时 index（GIT_INDEX_FILE 指向副本）上 add -A → write-tree → commit-tree
 * （parent = 子基线 sha）→ 子 worktree cherry-pick --no-commit 应用 → reset --soft
 * 推进子分支到回放提交。全程不碰领队 index/工作区/refs，零 stash 零 reset 用户区。
 *
 * 锁加固：全部 git 调用注入 GIT_OPTIONAL_LOCKS=0（只读命令不再 opportunistic 拿
 * index 锁，领队侧持有 index.lock 时盘点照常），且任何步骤撞 index.lock /
 * Another git process 都退避重试（400-900ms 抖动 × 2）而非立即拒单；重试耗尽才拒，
 * 拒单文案指明「领队 git 并发写冲突，请稍后重派」。子侧应用段另有陈锁清除：
 * 重试耗尽仍是锁错时，子 worktree 的 index.lock（rev-parse --git-path 定位）mtime
 * 距今超 5s 视为建树竞态残留（子 worktree 刚建、agent 未启动、无并发写者），删锁后
 * 追加最后一次尝试；锁新鲜、锁路径越出子 worktree 自己的 gitdir 容器（env 污染
 * GIT_DIR 指向主仓时会解析到主仓锁——容器校验防误删领队/主仓锁）或删除失败按重试
 * 耗尽处理；领队侧锁一律不删。
 *
 * 回放提交即子分支起始提交（子分支 tip = 回放提交）：此后 digest/集成都以它为基线，
 * 领队的改动不算子产出、不进子 git 小节。失败一律 refused + 具名原因，由调用方拒建单。
 * 体量闸先行：未跟踪文件数 >2000、总体积 >200MiB 或含软链 → 拒（gitignore 掉的依赖
 * 目录本就不在增量里；子单需要完整依赖时领队应先提交 lockfile——文档写明的边界）。
 * 未跟踪盘点（ls-files）超时即拒单：大仓盘点限时 15s（含锁退避重试），宁可拒建单
 * 回灌原因让领队改派，也不拿残缺增量当基线静默回放。
 * 稀疏单（options.sparseDirs，§6.3 关键点）：回放清单与稀疏范围取并集——子树 cone 外
 * 路径带 skip-worktree 位，cherry-pick 触达时留下「index 已改、工作树未物化」暗坑；
 * 回放前把增量触达目录补进 cone 再应用，并集重设失败回落全量（加速捷径不是正确性
 * 依赖），连回落都失败才拒单；回放后再逐路径核验物化，缺一件即拒单回滚，绝不交一棵
 * 「index 有、文件无」的树给子 agent。
 */
export async function replayLeaderBaseline(leaderWorkdir: string, childWorkdir: string, childBaseSha: string, testHooks?: BaselineReplayTestHooks, options?: BaselineReplayOptions): Promise<BaselineReplayResult> {
  if (!leaderWorkdir || !childWorkdir || !childBaseSha) return replayRefused('回放前置缺失：workdir 或子基线为空')
  // 全程禁 opportunistic index 锁：只读盘点在领队侧 index.lock 存在时也照常执行
  const lockEnv: NodeJS.ProcessEnv = { ...repoProbeEnv(), GIT_OPTIONAL_LOCKS: '0' }
  // 体量闸先行（只读）：未跟踪清单 + 已跟踪改动一次盘明，零增量直接走零开销路径；
  // 未跟踪盘点（ls-files）超时即拒单——不拿残缺清单当基线回放
  const [list, quiet, trackedNames, originalDiff] = await Promise.all([
    runGitWithLockRetry(leaderWorkdir, ['ls-files', '--others', '--exclude-standard', '-z'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--quiet', 'HEAD'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--name-only', '-z', 'HEAD'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 15000, lockEnv)
  ])
  if (!list.ok) return replayRefused(`无法盘点领队未跟踪文件：${gitError(list)}${lockConflictSuffix(list)}`)
  if (!quiet.ok && quiet.code !== 1) return replayRefused(`无法对比领队工作区与 HEAD：${gitError(quiet)}${lockConflictSuffix(quiet)}`)
  if (!trackedNames.ok) return replayRefused(`无法列出领队已跟踪改动：${gitError(trackedNames)}${lockConflictSuffix(trackedNames)}`)
  if (!originalDiff.ok) return replayRefused(`无法核验领队原有暂存文件：${gitError(originalDiff)}${lockConflictSuffix(originalDiff)}`)
  const untracked = splitUntracked(list.stdout)
  const trackedPaths = trackedNames.stdout.split('\0').filter(Boolean)
  const trackedCount = trackedPaths.length
  const originalEntries = originalDiff.stdout.split('\0')
  if (originalEntries.pop() !== '') return replayRefused('领队原有暂存清单不完整，拒绝回放')
  const originalStaged = new Map<string, string>()
  const originalTracked = new Map<string, { mode: string; oid: string; status: string }>()
  for (let index = 0; index < originalEntries.length; index += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])$/.exec(originalEntries[index] ?? '')
    const rel = originalEntries[index + 1]
    if (!match || !rel || originalStaged.has(rel) || originalTracked.has(rel)) return replayRefused('领队原有暂存清单格式异常，拒绝回放')
    if (match[4] === 'A' && match[1] === '000000') originalStaged.set(rel, match[3])
    else if (match[1] !== '000000' && ['M', 'D', 'T'].includes(match[4])) originalTracked.set(rel, { mode: match[2], oid: match[3], status: match[4] })
    else return replayRefused(`领队原有暂存状态不支持安全回放（${rel}），拒绝回放`)
  }
  for (const rel of new Set([...trackedPaths, ...originalTracked.keys()])) {
    const issue = replayParentIssue(leaderWorkdir, rel, true)
    if (issue) return replayRefused(issue)
  }
  for (const rel of originalStaged.keys()) {
    const issue = replayParentIssue(leaderWorkdir, rel, false)
    if (issue) return replayRefused(issue)
    try { fs.lstatSync(path.join(leaderWorkdir, rel)) }
    catch { return replayRefused(`原有暂存新增文件在采集前消失（${rel}），拒绝回放，请重派`) }
  }
  if (!trackedCount && !untracked.length && !originalStaged.size && !originalTracked.size) {
    const cachedQuiet = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--quiet', 'HEAD'], 15000, lockEnv)
    if (!cachedQuiet.ok && cachedQuiet.code !== 1) return replayRefused(`无法核验领队暂存状态：${gitError(cachedQuiet)}${lockConflictSuffix(cachedQuiet)}`)
    if (!cachedQuiet.ok) return replayRefused('领队暂存增量与工作区不一致，拒绝跳过回放，请检查暂存文件后重派')
    return replaySkipped('领队无未提交增量，子单零开销跳过回放')
  }

  // lstat 体量闸：只针对未跟踪部分（已跟踪改动体量天然受仓库约束）
  let files = 0
  let bytes = 0
  const symlinks: string[] = []
  const symlinkParentCache = new Map<string, boolean>()
  for (const rel of untracked) {
    let parent = leaderWorkdir
    let hasSymlinkParent = false
    const components = rel.split('/')
    for (const component of components.slice(0, -1)) {
      parent = path.join(parent, component)
      let isSymlink = symlinkParentCache.get(parent)
      if (isSymlink === undefined) {
        try { isSymlink = fs.lstatSync(parent).isSymbolicLink() }
        catch { return replayRefused(`无法核验未跟踪路径的父目录（${rel}），拒绝回放`) }
        symlinkParentCache.set(parent, isSymlink)
      }
      if (isSymlink) { hasSymlinkParent = true; break }
    }
    if (hasSymlinkParent) { symlinks.push(rel); continue }
    let info: fs.Stats
    try { info = fs.lstatSync(path.join(leaderWorkdir, rel)) }
    catch { return replayRefused(`无法核验未跟踪文件（${rel}），拒绝回放`) }
    if (info.isSymbolicLink()) { symlinks.push(rel); continue }
    if (!info.isFile()) continue
    files++
    bytes += info.size
    if (files > REPLAY_MAX_FILES || bytes > REPLAY_MAX_BYTES) {
      return replayRefused(`回放增量超限：未跟踪 ${files} 个文件 / ${Math.ceil(bytes / 1024 / 1024)}MiB（上限 ${REPLAY_MAX_FILES} 个 / ${REPLAY_MAX_BYTES / 1024 / 1024}MiB）——请 gitignore 或先提交`)
    }
  }
  if (symlinks.length) {
    return replayRefused(`回放增量含软链（${symlinks[0]}${symlinks.length > 1 ? ` 等 ${symlinks.length} 个` : ''}），回放不追随软链——请 gitignore、先提交或将软链移出领队工作区后重派`)
  }

  // 私有 index 采集：副本播种失败不可怕，read-tree 重建只是冷缓存
  const headResult = await runGitWithLockRetry(leaderWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
  const head = headResult.ok ? headResult.stdout.trim() : ''
  if (!head) return replayRefused(`领队工作区无 HEAD（空仓库），无法回放${headResult.ok ? '' : `：${gitError(headResult)}${lockConflictSuffix(headResult)}`}`)
  const tmpIndex = path.join(os.tmpdir(), `agentdeck-replay-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.index`)
  const env: NodeJS.ProcessEnv = { ...lockEnv, GIT_INDEX_FILE: tmpIndex }
  const addArgs = ['add', '-A', '--', '.', ...pathspecExcludes()]
  try {
    let seeded = false
    try {
      const indexPath = await runGit(leaderWorkdir, ['rev-parse', '--git-path', 'index'], 15000, lockEnv)
      const rel = indexPath.ok ? indexPath.stdout.trim() : ''
      if (rel) {
        const src = path.isAbsolute(rel) ? rel : path.join(leaderWorkdir, rel)
        fs.copyFileSync(src, tmpIndex)
        seeded = true
      }
    } catch {}
    for (const rel of new Set([...trackedPaths, ...originalTracked.keys()])) {
      const issue = replayParentIssue(leaderWorkdir, rel, true)
      if (issue) return replayRefused(issue)
    }
    for (const rel of originalStaged.keys()) {
      const issue = replayParentIssue(leaderWorkdir, rel, false)
      if (issue) return replayRefused(issue)
      try { fs.lstatSync(path.join(leaderWorkdir, rel)) }
      catch { return replayRefused(`原有暂存新增文件在采集期间消失（${rel}），拒绝回放，请重派`) }
    }
    let added = await runGitWithLockRetry(leaderWorkdir, addArgs, 60000, env)
    if (!added.ok && seeded) {
      const rebuilt = await runGitWithLockRetry(leaderWorkdir, ['read-tree', head], 30000, env)
      if (rebuilt.ok) added = await runGitWithLockRetry(leaderWorkdir, addArgs, 60000, env)
    }
    if (!added.ok) return replayRefused(`私有 index 采集失败：${gitError(added)}${lockConflictSuffix(added)}`)
    const changed = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 30000, env)
    if (!changed.ok) return replayRefused(`无法核验实际回放路径：${gitError(changed)}${lockConflictSuffix(changed)}`)
    const changedEntries = changed.stdout.split('\0')
    if (changedEntries.pop() !== '') return replayRefused('实际回放路径清单不完整，拒绝回放')
    const changedPaths = new Map<string, { mode: string; oid: string; status: string }>()
    for (let index = 0; index < changedEntries.length; index += 2) {
      const match = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])$/.exec(changedEntries[index] ?? '')
      const rel = changedEntries[index + 1]
      if (!match || !rel || changedPaths.has(rel)) return replayRefused('实际回放路径清单格式异常，拒绝回放')
      changedPaths.set(rel, { mode: match[1], oid: match[2], status: match[3] })
      const issue = replayParentIssue(leaderWorkdir, rel, match[3] === 'D')
      if (issue) return replayRefused(issue)
    }
    for (const [rel, original] of originalTracked) {
      const actual = changedPaths.get(rel)
      if (!actual || actual.mode !== original.mode || actual.oid !== original.oid || actual.status !== original.status) {
        return replayRefused(`领队原有暂存已跟踪改动与工作区不一致（${rel}），拒绝回放——请检查暂存文件后重派`)
      }
    }
    const staged = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--diff-filter=A', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 30000, env)
    if (!staged.ok) return replayRefused(`无法核验实际暂存文件：${gitError(staged)}${lockConflictSuffix(staged)}`)
    const entries = staged.stdout.split('\0')
    if (entries.pop() !== '') return replayRefused('实际暂存清单不完整，拒绝回放')
    const untrackedPaths = new Set(untracked)
    const stagedUntrackedPaths = new Set<string>()
    const stagedForLimit: string[] = []
    const stagedPaths = new Set<string>()
    for (let index = 0; index < entries.length; index += 2) {
      const match = /^:000000 ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) A$/.exec(entries[index] ?? '')
      const rel = entries[index + 1]
      if (!match || !rel) return replayRefused('实际暂存清单格式异常，拒绝回放')
      if (stagedPaths.has(rel)) return replayRefused('实际暂存清单含重复路径，拒绝回放')
      stagedPaths.add(rel)
      if (match[1] !== '100644' && match[1] !== '100755') return replayRefused(`实际暂存增量含软链或非普通文件（${rel}），拒绝回放`)
      let parent = leaderWorkdir
      try {
        for (const component of rel.split('/').slice(0, -1)) {
          parent = path.join(parent, component)
          if (fs.lstatSync(parent).isSymbolicLink()) return replayRefused(`回放增量含软链父目录（${rel}），拒绝回放`)
        }
        if (!fs.lstatSync(path.join(leaderWorkdir, rel)).isFile()) return replayRefused(`暂存后文件类型变化（${rel}），拒绝回放`)
      } catch { return replayRefused(`暂存后无法核验未跟踪文件（${rel}），拒绝回放`) }
      const originalOid = originalStaged.get(rel)
      if (originalOid !== undefined) {
        if (originalOid !== match[2]) stagedForLimit.push(match[2])
        continue
      }
      if (!untrackedPaths.has(rel)) return replayRefused(`盘点后新增未跟踪文件（${rel}），拒绝回放，请重派`)
      stagedUntrackedPaths.add(rel)
      stagedForLimit.push(match[2])
    }
    for (const rel of originalStaged.keys()) {
      if (!stagedPaths.has(rel)) return replayRefused(`原有暂存新增文件在采集期间消失（${rel}），拒绝回放，请重派`)
    }
    if (stagedUntrackedPaths.size !== untracked.length || untracked.some((rel) => !stagedUntrackedPaths.has(rel))) {
      return replayRefused('盘点后未跟踪文件发生变化，拒绝回放，请重派')
    }
    files = stagedUntrackedPaths.size
    bytes = 0
    if (stagedForLimit.length) {
      const sizes = await gitBlobSizes(leaderWorkdir, stagedForLimit, env)
      if (!sizes.ok) return replayRefused(`无法核验实际暂存体积：${gitError(sizes)}`)
      const lines = sizes.stdout.trimEnd().split('\n')
      if (lines.length !== stagedForLimit.length) return replayRefused('实际暂存体积清单不完整，拒绝回放')
      for (let index = 0; index < lines.length; index++) {
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(lines[index].trim())
        if (!match || match[1] !== stagedForLimit[index]) return replayRefused('实际暂存对象类型或体积异常，拒绝回放')
        const blobBytes = Number(match[2])
        if (!Number.isSafeInteger(blobBytes)) return replayRefused('实际暂存对象体积超出可核验范围，拒绝回放')
        bytes += blobBytes
        if (stagedForLimit.length > REPLAY_MAX_FILES || bytes > REPLAY_MAX_BYTES) {
          return replayRefused(`回放增量超限：实际暂存新增 ${stagedForLimit.length} 个文件 / ${Math.ceil(bytes / 1024 / 1024)}MiB（上限 ${REPLAY_MAX_FILES} 个 / ${REPLAY_MAX_BYTES / 1024 / 1024}MiB）——请 gitignore 或先提交`)
        }
      }
    }
    const treeResult = await runGitWithLockRetry(leaderWorkdir, ['write-tree'], 60000, env)
    const tree = treeResult.stdout.trim()
    if (!treeResult.ok || !tree) return replayRefused(`write-tree 未产出树对象：${gitError(treeResult)}${lockConflictSuffix(treeResult)}`)
    const committed = await runGitWithLockRetry(leaderWorkdir, [...AGENT_GIT_IDENTITY, 'commit-tree', tree, '-p', childBaseSha, '-m', 'agentdeck: baseline'], 30000, env)
    if (!committed.ok) return replayRefused(`commit-tree 失败：${gitError(committed)}${lockConflictSuffix(committed)}`)
    const replaySha = committed.stdout.trim()
    if (!replaySha) return replayRefused('commit-tree 未产出提交')

    // B1（I16）：在首个子侧写操作（含 sparse-checkout set / cherry-pick / update-ref）之前先锁定并核验独立出生归属凭据，
    // 严禁从现场当前检出分支反向生成授权（防止同基线异分支 Y 切换后把回放提交写入非本人分支 Y）。
    const expectedWt = options?.expectedWorktree
    let childRepoDir: string | undefined
    let childBranch = ''
    let childGenerationId: string | undefined
    let childOwnerTaskId: string | undefined
    let managedStrict = false
    if (expectedWt) {
      if (!expectedWt.repoDir || !expectedWt.branch || !expectedWt.generationId || !expectedWt.ownerTaskId) {
        return replayRefused('回放缺少完整出生归属凭据（repoDir/branch/generationId/ownerTaskId），拒绝写入并保留现场', true)
      }
      childRepoDir = path.resolve(expectedWt.repoDir)
      childBranch = expectedWt.branch
      childGenerationId = expectedWt.generationId
      childOwnerTaskId = expectedWt.ownerTaskId
      managedStrict = true
    } else {
      const childResolved = await resolveManagedWorktree(childWorkdir)
      if (childResolved) {
        const meta = childResolved.metadata
        if (!meta || !meta.branch.trim() || !meta.generationId || !meta.ownerTaskId.trim()
          || !sameWorktreePath(meta.repoDir, childResolved.repoDir)
          || !sameWorktreePath(meta.path, childWorkdir)) {
          return replayRefused('托管子工作树缺少可靠 owner/branch/generation 元数据，拒绝回放并保留现场', true)
        }
        // 兼容独立 smoke 调用：托管目录仍以 sidecar 记载的出生分支为准，绝不以现场已切走的 HEAD 分支反推预期分支
        childRepoDir = childResolved.repoDir
        childBranch = meta.branch
        childGenerationId = meta.generationId
        childOwnerTaskId = meta.ownerTaskId
        managedStrict = true
      } else {
        const childBranchProbe = await probeCurrentBranch(childWorkdir)
        if (!childBranchProbe.ok || !childBranchProbe.branch || childBranchProbe.branch === 'HEAD') {
          return replayRefused(`无法确认子工作树检出分支（${childBranchProbe.ok ? 'detached HEAD' : childBranchProbe.reason}），拒绝回放`, true)
        }
        childBranch = childBranchProbe.branch
      }
    }
    const verifyChildReplayIdentity = async (): Promise<string | null> => {
      if (managedStrict) {
        if (!childRepoDir || !childGenerationId || !childOwnerTaskId) {
          return 'missing expected managed worktree identity'
        }
        const liveMeta = readMetadataFile(metadataFile(childRepoDir, path.basename(path.resolve(childWorkdir))))
        if (!liveMeta
          || liveMeta.ownerTaskId !== childOwnerTaskId
          || liveMeta.generationId !== childGenerationId
          || liveMeta.branch !== childBranch
          || liveMeta.cleanupStatus === 'pooled'
          || !sameWorktreePath(liveMeta.repoDir, childRepoDir)
          || !sameWorktreePath(liveMeta.path, childWorkdir)) {
          return `child worktree sidecar ownership/branch/generation mismatch (expected ${childOwnerTaskId}/${childBranch}/${childGenerationId})`
        }
        const genMismatch = await verifyWorktreeGeneration(childRepoDir, childWorkdir, childGenerationId, childBranch)
        if (genMismatch) return genMismatch
      }
      const cur = await probeCurrentBranch(childWorkdir)
      if (!cur.ok || cur.branch !== childBranch) {
        return `child worktree branch changed (expected ${childBranch}, got ${cur.ok ? (cur.branch || 'detached') : cur.reason ?? 'unknown'})`
      }
      return null
    }
    const preApplyIssue = await verifyChildReplayIdentity()
    if (preApplyIssue) {
      return replayRefused(`回放应用前子工作树归属/代际核验失败（${preApplyIssue}），保留现场`, true)
    }
    const preHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
    if (!preHead.ok || preHead.stdout.trim() !== childBaseSha) {
      return replayRefused(`回放应用前子分支已偏离基线（期望 ${childBaseSha.slice(0, 8)}，当前 ${preHead.ok ? preHead.stdout.trim().slice(0, 8) : gitError(preHead)}），保留现场`, true)
    }

    // §6.3 回放并集（稀疏单）：必须在上方归属与代际核验通过后才执行子侧写操作；
    // 回放前把增量触达目录补进 cone。重设失败回落全量（disable 恢复全目录物化），连回落都失败才拒单。
    let sparseReplayVerified = false
    if (options?.sparseDirs?.length) {
      const sparseProbe = await runGit(childWorkdir, ['config', '--bool', 'core.sparseCheckout'], 15000, lockEnv)
      if (sparseProbe.ok && sparseProbe.stdout.trim() === 'true') {
        sparseReplayVerified = true
        const union = sparseUnionDirs(changedPaths.keys(), options.sparseDirs)
        if (union) {
          const preSparseIssue = await verifyChildReplayIdentity()
          if (preSparseIssue) {
            return replayRefused(`稀疏范围重设前子工作树归属/代际变化（${preSparseIssue}），保留现场`, true)
          }
          const set = await runGit(childWorkdir, ['sparse-checkout', 'set', '--cone', '--', ...union], 60000, lockEnv)
          if (!set.ok) {
            const preDisableIssue = await verifyChildReplayIdentity()
            if (preDisableIssue) {
              return replayRefused(`稀疏回落前子工作树归属/代际变化（${preDisableIssue}），保留现场`, true)
            }
            const disable = await runGit(childWorkdir, ['sparse-checkout', 'disable'], 60000, lockEnv)
            if (!disable.ok) return replayRefused(`回放前稀疏范围并集重设失败且无法回落全量：${gitError(set)}`)
            sparseReplayVerified = false
          }
        }
      }
    }

    // 子 worktree 应用：parent==子基线 ⇒ cherry-pick 就是精确增量；
    // --quit 清理 sequencer 残留；分支指针推进走带期望旧值 childBaseSha 的原子 CAS（update-ref），
    // 绝不无条件 reset --soft/--hard 覆盖并发新提交；失败回滚同样先 CAS 退回再仅重置 index/worktree。
    const prePickIssue = await verifyChildReplayIdentity()
    if (prePickIssue) {
      return replayRefused(`cherry-pick 前子工作树归属/代际变化（${prePickIssue}），保留现场`, true)
    }
    const pick = await runChildApplyGit(childWorkdir, ['cherry-pick', '--no-commit', replaySha], 60000, lockEnv, verifyChildReplayIdentity)
    if (pick.guardBlocked) {
      return replayRefused(`子单回放应用重试前归属/代际变化（${pick.guardBlocked}），保留现场`, true)
    }
    if (!pick.ok) {
      const abortIssue = await verifyChildReplayIdentity()
      if (!abortIssue) {
        await runGit(childWorkdir, ['cherry-pick', '--abort'], 15000, lockEnv)
      }
      return replayRefused(`子单回放应用失败：${gitError(pick)}${lockConflictSuffix(pick)}`, Boolean(abortIssue))
    }
    const quitIssue = await verifyChildReplayIdentity()
    if (quitIssue) {
      return replayRefused(`cherry-pick --quit 前子工作树归属/代际变化（${quitIssue}），保留现场`, true)
    }
    await runGit(childWorkdir, ['cherry-pick', '--quit'], 15000, lockEnv)
    const casAdvance = await runGitWithLockRetry(
      childWorkdir,
      ['update-ref', `refs/heads/${childBranch}`, replaySha, childBaseSha],
      30000,
      lockEnv,
      false,
      verifyChildReplayIdentity
    )
    if (!casAdvance.ok) {
      const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
        expectedBranch: childBranch,
        expectedCurrentSha: childBaseSha,
        repoDir: childRepoDir,
        generationId: childGenerationId,
        verifyIdentity: verifyChildReplayIdentity
      })
      return replayRefused(
        `子分支推进到回放提交失败：${gitError(casAdvance)}${lockConflictSuffix(casAdvance)}；${rollback.reason}`,
        Boolean(casAdvance.guardBlocked || rollback.scenePreserved)
      )
    }
    const status = await runChildApplyGit(childWorkdir, ['status', '--porcelain'], 15000, lockEnv)
    const clean = testHooks?.postSoftResetStatusResult?.(status) ?? status
    if (!clean.ok || clean.stdout.trim()) {
      const cause = clean.ok
        ? '回放后子 worktree 状态不自洽（status 非空）'
        : `回放后无法核验子 worktree 状态：${gitError(clean)}${lockConflictSuffix(clean)}`
      const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
        expectedBranch: childBranch,
        expectedCurrentSha: replaySha,
        repoDir: childRepoDir,
        generationId: childGenerationId,
        verifyIdentity: verifyChildReplayIdentity
      })
      return replayRefused(`${cause}；${rollback.reason}`, Boolean(rollback.scenePreserved))
    }
    // 稀疏单回放后的物化核验（§6.3 暗坑的最后一道闸）：并集应让每个非删除路径真实落在
    // 工作树里；git 版本行为差异若仍把路径按 skip-worktree 藏起来，宁可拒单回滚也不交
    // 「index 有、文件无」的树给子 agent（status 因 skip-worktree 位看不出来，只能逐路径验）
    if (sparseReplayVerified) {
      for (const [rel, info] of changedPaths) {
        if (info.status === 'D') continue
        if (!pathEntryExists(path.join(childWorkdir, rel))) {
          const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
            expectedBranch: childBranch,
            expectedCurrentSha: replaySha,
            repoDir: childRepoDir,
            generationId: childGenerationId,
            verifyIdentity: verifyChildReplayIdentity
          })
          return replayRefused(`回放后增量路径未物化（${rel}，稀疏范围并集未生效）；${rollback.reason}`, Boolean(rollback.scenePreserved))
        }
      }
    }
    // H2（I16）：交接前末次核验必须同时满足「出生归属/代际一致」与「HEAD === replaySha」；
    // 任一失配（含回放推进到 R 后并发方提交 B 且工作区保持干净的情形）一律拒收交接并保留现场，绝不宣告 applied。
    const finalIdentityIssue = await verifyChildReplayIdentity()
    if (finalIdentityIssue) {
      return replayRefused(`回放交接前子工作树归属/代际变化（${finalIdentityIssue}），拒绝交接并保留现场`, true)
    }
    const finalHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
    if (!finalHead.ok || finalHead.stdout.trim() !== replaySha) {
      return replayRefused(
        `回放交接前子分支 HEAD 已偏离回放提交（期望 ${replaySha.slice(0, 8)}，当前 ${finalHead.ok ? finalHead.stdout.trim().slice(0, 8) : gitError(finalHead)}），拒绝交接并保留现场`,
        true
      )
    }
    // 子 worktree 元数据的 baseSha 同步改写：digest/集成的基线指向回放提交（防双算）
    const resolved = await resolveManagedWorktree(childWorkdir)
    if (resolved?.metadata) {
      if ((childGenerationId && resolved.metadata.generationId !== childGenerationId)
        || (childOwnerTaskId && resolved.metadata.ownerTaskId !== childOwnerTaskId)) {
        return replayRefused('回放写元数据前子工作树归属或代际已变更，拒绝交接并保留现场', true)
      }
      try { updateMetadata(resolved.metadata, { baseSha: replaySha }) } catch {}
    }
    return { status: 'applied', commitSha: replaySha, files: trackedCount + files, bytes, reason: '' }
  } finally {
    try { fs.unlinkSync(tmpIndex) } catch {}
  }
}
