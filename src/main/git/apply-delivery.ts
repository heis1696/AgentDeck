// 把交付分支应用到主工作区，并记录与比对已交付快照。
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { git, readOnlyGitEnv, runGit, gitError, gitPerfArgs, runGitWithLockRetry, AGENT_GIT_IDENTITY, type GitCommandResult } from './exec'
import { sameWorktreePath, isWithin } from './paths'
import { branchHead, probeCurrentBranch, isBranchAncestor, isIntegrationBranch } from './repo'
import { resolveManagedWorktree } from './worktree-metadata'
import { planGitOpTimeout } from './scale'
import { withWorktreePathLock } from './locks'
import { isExcludedUntrackedArtifact } from './worktree-remove'
import { normalizeRepoFilePath } from './diff'
import { observeCheckpointDelivery } from '../checkpoint-code-receipt'

export interface WorkdirMergeResult {
  deliverySha?: string
  ok: boolean
  advanced: boolean
  conflict: boolean
  dirty: boolean
  stale?: boolean
  /** Git 没跑完（超时或出错），工作区未改动，来源可以重试。与「有重叠改动」分开，不能混报 */
  incomplete?: boolean
  /** 本次应用总耗时与最慢的一步，用于说明慢在哪里 */
  elapsedMs?: number
  slowestStep?: string
  abortFailed?: boolean
  keptConflict?: boolean
  conflictFiles?: string[]
  /** dirty 时与本次交付重叠的本地改动路径；为空表示整体状态不允许应用 */
  overlapFiles?: string[]
  targetBranch?: string
  headSha?: string
  message: string
}

/** 交付路径与本地改动的重叠：同名（忽略大小写）或互为父子目录 */
function overlappingPaths(touched: readonly string[], local: readonly string[]): string[] {
  const key = (name: string) => name.replace(/\/$/, '').toLowerCase()
  const parents = (name: string) => {
    const out: string[] = []
    for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) out.push(name.slice(0, at))
    return out
  }
  const exact = new Set(touched.map(key))
  const above = new Set([...exact].flatMap(parents))
  return [...new Set(local)].filter(name => {
    const value = key(name)
    return exact.has(value) || above.has(value) || parents(value).some(parent => exact.has(parent))
  })
}

type RunStep = (step: string, dir: string, args: string[], env: NodeJS.ProcessEnv) => Promise<GitCommandResult>

/** 命令行长度有限，路径分批传入 */
function pathBatches(paths: readonly string[]): string[][] {
  const out: string[][] = []
  let size = Infinity
  for (const name of paths) {
    if (size + name.length > 12_000) { out.push([]); size = 0 }
    out[out.length - 1].push(name)
    size += name.length + 3
  }
  return out
}

/** 指定路径在工作区里与私有索引不一致的部分。只读这些文件：刷新整个索引会重读全仓库，大仓要几分钟。
 *  tracked 是索引里已有的路径，added 是将要新建的路径。Git 出错时返回失败的那一步。 */
async function changedPaths(root: string, tracked: readonly string[], added: readonly string[], removed: ReadonlySet<string>,
  run: (step: string, args: string[]) => Promise<GitCommandResult>): Promise<{ paths: string[] } | { failed: GitCommandResult }> {
  const paths: string[] = []
  for (const batch of pathBatches(tracked)) {
    const refreshed = await run('核对本次涉及的文件', ['--literal-pathspecs', 'add', '--refresh', '--sparse', '--', ...batch])
    if (!refreshed.ok) return { failed: refreshed }
    const changed = await run('核对本次涉及的文件', ['--literal-pathspecs', 'diff-files', '--no-ext-diff', '--name-only', '-z', '--', ...batch])
    if (!changed.ok) return { failed: changed }
    paths.push(...changed.stdout.split('\0').filter(Boolean))
  }
  const stat = (name: string) => fs.promises.lstat(path.join(root, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return undefined
  })
  const parents = new Set<string>()
  // 只改大小写的重命名：磁盘上看到的就是即将移走的旧文件
  const leaving = new Set([...removed].map(name => name.toLowerCase()))
  for (const name of added) {
    // 磁盘上已有同名内容，无论未跟踪还是被忽略，都不能覆盖
    if (!leaving.has(name.toLowerCase()) && await stat(name)) paths.push(name)
    for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) parents.add(name.slice(0, at))
  }
  for (const parent of parents) {
    const info = await stat(parent)
    if (info && !info.isDirectory() && !leaving.has(parent.toLowerCase())) paths.push(parent)
  }
  return { paths: [...new Set(paths)] }
}

function publicationModes(record: string, name: string) {
  const modes = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [AMD]$/.exec(record)
  if (!modes || !name || normalizeRepoFilePath(name) !== name || /(^|\/)\.git(\/|$)/i.test(name)
    || ![modes[1], modes[2]].every(mode => ['000000', '100644', '100755'].includes(mode))) return
  return modes
}

async function publishDelivery(root: string, raw: string, patch: string, env: NodeJS.ProcessEnv, run: RunStep,
  incomplete: (step: string, result?: GitCommandResult) => WorkdirMergeResult, expired: () => boolean,
  validate: () => Promise<WorkdirMergeResult | undefined>): Promise<string | WorkdirMergeResult | undefined> {
  const gitDir = (await git(root, ['rev-parse', '--absolute-git-dir'], 15000, readOnlyGitEnv())).trim()
  if (!gitDir || !raw.endsWith('\0') || raw.includes('\ufffd')) return '无法核对工作树文件清单'
  const journal = await fs.promises.mkdtemp(path.join(gitDir, 'agentdeck-recovery-'))
  const staging = path.join(journal, 'next')
  const entries: Array<{ name: string; file: string; backup: string; next: string; existed: boolean; deleted: boolean; digest?: string; moved?: boolean; published?: boolean }> = []
  const digest = async (file: string) => {
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    return hash.digest('hex')
  }
  let retain = false
  try {
    await fs.promises.mkdir(staging)
    const records = raw.split('\0')
    for (let index = 0; index < records.length - 1; index += 2) {
      const name = records[index + 1]
      const modes = publicationModes(records[index], name)
      if (!modes) return '文件类型或路径无法安全写入，已保留来源'
      const file = path.join(root, name)
      const next = path.join(staging, name)
      const backup = path.join(journal, 'original', name)
      const existed = modes[1] !== '000000'
      const deleted = modes[2] === '000000'
      let parent = path.dirname(file)
      while (parent !== root && !sameWorktreePath(parent, root)) {
        if (!isWithin(root, parent) || parent === path.dirname(parent)) throw new Error('文件路径越界')
        const info = await fs.promises.lstat(parent).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (info && !info.isDirectory()) throw new Error('文件父目录已变化')
        parent = path.dirname(parent)
      }
      if (existed) {
        if (!(await fs.promises.lstat(file)).isFile()) throw new Error('来源文件类型已变化')
        await fs.promises.mkdir(path.dirname(next), { recursive: true })
        await fs.promises.mkdir(path.dirname(backup), { recursive: true })
        await fs.promises.copyFile(file, next, fs.constants.COPYFILE_EXCL)
      }
      entries.push({ name, file, backup, next, existed, deleted, digest: existed ? await digest(next) : undefined })
    }
    const stagingEnv = { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: staging }
    const refreshed = await run('准备写入', staging, ['update-index', '--ignore-missing', '--refresh'], stagingEnv)
    if (!refreshed.ok) return refreshed.timedOut ? incomplete('准备写入', refreshed) : gitError(refreshed)
    const applied = await run('生成新文件', staging, [...gitPerfArgs(false), 'apply', '--index', '--whitespace=nowarn', '--', patch], stagingEnv)
    if (!applied.ok) return applied.timedOut ? incomplete('生成新文件', applied) : gitError(applied)
    await fs.promises.writeFile(path.join(journal, 'files.json'), JSON.stringify(entries), { flag: 'wx' })
    const invalid = await validate()
    if (invalid) return invalid
    // 过了这里就要写工作区，中途不再因超时停下
    if (expired()) return incomplete('写入前核对')
    for (const entry of entries) {
      if (entry.existed) {
        await fs.promises.rename(entry.file, entry.backup)
        entry.moved = true
        if (!(await fs.promises.lstat(entry.backup)).isFile() || await digest(entry.backup) !== entry.digest) throw new Error(`文件已被修改 ${entry.name}`)
      }
      if (!entry.deleted) {
        await fs.promises.mkdir(path.dirname(entry.file), { recursive: true })
        await fs.promises.link(entry.next, entry.file)
        entry.published = true
      }
    }
    return undefined
  } catch (error) {
    for (const entry of entries.reverse()) {
      try {
        if (entry.published) {
          const [live, expected] = await Promise.all([fs.promises.lstat(entry.file), fs.promises.lstat(entry.next)])
          if (live.ino !== expected.ino || live.dev !== expected.dev) throw new Error('文件已变化')
          await fs.promises.rename(entry.file, path.join(journal, `interrupted-${crypto.randomUUID()}`))
          retain = true
        }
        if (entry.moved) await fs.promises.link(entry.backup, entry.file)
      } catch { retain = true }
    }
    return `交付中止，来源已保留。${String(error)}${retain ? `。恢复目录 ${journal}` : ''}`
  } finally {
    if (!retain) await fs.promises.rm(journal, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

/** name-status 输出按「快照里存在」和「快照里已删除」分开 */
function splitStatus(raw: string): { tracked: string[]; removed: string[] } {
  const tracked: string[] = [], removed: string[] = []
  const parts = raw.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) (parts[i] === 'D' ? removed : tracked).push(parts[i + 1])
  return { tracked, removed }
}

export function deliveryRef(root: string, branch: string, head: string, taskId: string): string {
  const key = createHash('sha256').update(JSON.stringify([root, branch, head, taskId])).digest('hex')
  return `refs/agentdeck/staging/${key}`
}

/** A pinned snapshot also requires publishable file modes and an untouched index on delivery paths. */
export async function matchesWorkspaceDelivery(dir: string, branch: string, head: string, taskId: string,
  expectedSnapshotSha?: string): Promise<boolean> {
  const root = (await git(dir, ['rev-parse', '--show-toplevel'], 15000, readOnlyGitEnv())).trim()
  if (!root || !branch || !head || !taskId) return false
  const saved = await branchHead(root, deliveryRef(root, branch, head, taskId))
  const strict = expectedSnapshotSha !== undefined
  if (!saved || (strict && expectedSnapshotSha !== saved)) return false
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentdeck-preview-'))
  const readEnv = strict ? { ...readOnlyGitEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' } : readOnlyGitEnv()
  const env = { ...readEnv, GIT_INDEX_FILE: path.join(directory, 'index') }
  try {
    if (!(await runGit(root, ['read-tree', saved], 30000, env)).ok) return false
    // 只核对本交付涉及的路径，其他 issue 或用户的改动不影响结论
    const delivered = await runGit(root, ['diff-tree', '-r', '--no-renames',
      ...(strict ? ['--raw', '--ignore-submodules=none'] : ['--name-status']), '-z', head, saved, '--'], 30000, env)
    if (!delivered.ok) return false
    const { tracked, removed } = strict ? { tracked: [] as string[], removed: [] as string[] } : splitStatus(delivered.stdout)
    if (strict && delivered.stdout) {
      if (!delivered.stdout.endsWith('\0') || delivered.stdout.includes('\ufffd')) return false
      const records = delivered.stdout.split('\0')
      for (let i = 0; i + 1 < records.length; i += 2) {
        const name = records[i + 1]
        const modes = publicationModes(records[i], name)
        if (!modes) return false
        if (modes[2] === '000000') removed.push(name)
        else tracked.push(name)
      }
    }
    if (!strict && !tracked.length && !removed.length) return false
    const local = await changedPaths(root, tracked, removed, new Set(), (_step, args) => runGit(root,
      [...(strict ? ['-c', 'core.fsmonitor=false'] : []), ...args], 30000, env))
    if (!('paths' in local) || local.paths.length) return false
    if (!strict) return true
    const staged = await runGit(root, ['diff', '--cached', '--no-ext-diff', '--no-renames',
      '--no-relative', '--ignore-submodules=none', '--name-only', '-z', head, '--'], 30000, readEnv)
    return staged.ok && !staged.stdout.includes('\ufffd') && (!staged.stdout || staged.stdout.endsWith('\0'))
      && !overlappingPaths([...tracked, ...removed], staged.stdout.split('\0').filter(Boolean)).length
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

export async function mergeBranchIntoWorkdir(
  targetDir: string,
  sourceBranch: string,
  options: { expectedBranch?: string; expectedSourceSha?: string; expectedTargetSha?: string; keepConflict?: boolean; taskId?: string; replayBaseSha?: string; managedTarget?: WorktreeInfo
    /** 总时限（时间戳）。写工作区之前到点就停下，工作区保持原样 */
    deadline?: number } = {}
): Promise<WorkdirMergeResult> {
  const refuse = (
    message: string,
    extra: Partial<WorkdirMergeResult> = {}
  ): WorkdirMergeResult => ({
    ok: false,
    advanced: false,
    conflict: false,
    dirty: false,
    ...extra,
    message
  })
  if (!targetDir || !fs.existsSync(targetDir)) return refuse('目标工作目录不存在')
  if (!sourceBranch.trim()) return refuse('源分支名为空')
  const startedAt = Date.now()
  const spent = new Map<string, number>()
  const expired = () => options.deadline !== undefined && Date.now() >= options.deadline
  const incomplete = (step: string, result?: GitCommandResult): WorkdirMergeResult => {
    const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
    return refuse(!result || result.timedOut || expired()
      ? `${step}时超过时限（已用 ${seconds} 秒），已停止，工作区未改动`
      : `${step}时 Git 出错，工作区未改动：${gitError(result)}`, { incomplete: true })
  }
  const finish = (result: WorkdirMergeResult): WorkdirMergeResult => {
    const slowest = [...spent].sort((a, b) => b[1] - a[1])[0]
    return { ...result, elapsedMs: Date.now() - startedAt, ...(slowest ? { slowestStep: slowest[0] } : {}) }
  }
  return withWorktreePathLock(targetDir, async () => {
    if (expired()) return incomplete('等待其他 Git 操作')
    const branchProbe = await probeCurrentBranch(targetDir)
    if (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD') {
      return refuse(branchProbe.ok ? '目标工作区处于 detached HEAD 状态，无法自动合入分支' : `目标工作区分支不可用：${branchProbe.reason}`)
    }
    const targetBranch = branchProbe.branch
    if (options.expectedBranch && targetBranch !== options.expectedBranch) {
      return refuse(`当前分支已切换为 ${targetBranch}（期望 ${options.expectedBranch}），停止合入避免合错分支`, { targetBranch, ...(options.expectedTargetSha !== undefined ? { stale: true } : {}) })
    }
    const sourceRef = `refs/heads/${sourceBranch}`
    const sourceHead = await branchHead(targetDir, sourceRef)
    if (!sourceHead) {
      return refuse(`源分支不存在：${sourceBranch}`, { targetBranch, ...(options.expectedSourceSha !== undefined ? { stale: true } : {}) })
    }
    const headBefore = await branchHead(targetDir, 'HEAD')
    if (!headBefore) return refuse('无法读取目标工作区 HEAD', { targetBranch })
    if ((options.expectedSourceSha !== undefined && sourceHead !== options.expectedSourceSha)
      || (options.expectedTargetSha !== undefined && headBefore !== options.expectedTargetSha)) {
      return refuse('源分支或目标分支已变化，请刷新后重新审查', { targetBranch, stale: true, headSha: headBefore })
    }
    const mergeHeadCheck = await runGitWithLockRetry(targetDir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, readOnlyGitEnv())
    if (!mergeHeadCheck.ok && mergeHeadCheck.code !== 1) {
      return refuse('无法核验目标工作区的 MERGE_HEAD，请检查后重试', { targetBranch, dirty: true })
    }
    if (mergeHeadCheck.ok && mergeHeadCheck.stdout.trim()) {
      return refuse(`目标工作区（${targetBranch}）存在未完成的合并（MERGE_HEAD），请先处理后再合入`, { targetBranch, dirty: true, conflict: true })
    }
    const refsStillCurrent = async () => {
      const [branch, source, target] = await Promise.all([
        probeCurrentBranch(targetDir), branchHead(targetDir, sourceRef), branchHead(targetDir, 'HEAD')
      ])
      return branch.ok && branch.branch === targetBranch && source === sourceHead && target === headBefore
    }
    if (await isBranchAncestor(targetDir, sourceHead, headBefore)) {
      if (!(await refsStillCurrent())) return refuse('源分支或目标分支已变化，请刷新后重新审查', { targetBranch, stale: true })
      return { ok: true, advanced: false, conflict: false, dirty: false, targetBranch, headSha: headBefore, message: '' }
    }
    const root = (await git(targetDir, ['rev-parse', '--show-toplevel'], 15000, readOnlyGitEnv())).trim()
    if (!root) return refuse('无法定位目标工作树', { targetBranch })
    // 有总时限时直接用剩余时间，不必为估算超时去遍历全仓库
    const planned = options.deadline === undefined ? await planGitOpTimeout(root, 'merge') : 0
    const run: RunStep = async (step, dir, args, stepEnv) => {
      const at = Date.now()
      const left = options.deadline === undefined ? planned : options.deadline - at
      if (left <= 0) return { ok: false, stdout: '', stderr: '', code: null, timedOut: true }
      const result = await runGit(dir, args, left, stepEnv, true)
      spent.set(step, (spent.get(step) ?? 0) + Date.now() - at)
      return result
    }
    const ref = deliveryRef(root, targetBranch, headBefore, options.taskId ?? '')
    const saved = await branchHead(root, ref)
    let previous = saved || headBefore
    const managed = options.managedTarget
    const ownsTarget = async () => {
      if (!managed) return !isIntegrationBranch(targetBranch)
      const metadata = (await resolveManagedWorktree(root))?.metadata
      return isIntegrationBranch(targetBranch) && managed.branch === targetBranch && sameWorktreePath(managed.path, root)
        && !!metadata && metadata.branch === targetBranch && metadata.ownerTaskId === managed.ownerTaskId
        && !!managed.generationId && metadata.generationId === managed.generationId
    }
    if (!await ownsTarget()) return refuse('无法确认集成工作树归属，已保留来源', { targetBranch, stale: true })
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentdeck-apply-'))
    const env = { ...readOnlyGitEnv(), GIT_INDEX_FILE: path.join(directory, 'index') }
    const privateGit = (step: string, args: string[]) => run(step, root, [...gitPerfArgs(false), ...args], env)
    // 已写工作区之后的收尾不受总时限约束，否则会留下没有记录的改动
    const settleGit = (args: string[]) => runGit(root, [...gitPerfArgs(false), ...args], 60_000, env, true)
    const dirty = (files: string[]) => refuse(
      `工作区中 ${files.slice(0, 5).join('、')}${files.length > 5 ? ` 等 ${files.length} 个文件` : ''} 有未提交改动，与本次交付重叠，已停止应用`,
      { targetBranch, dirty: true, overlapFiles: files })
    const names = (raw: string) => raw.split('\0').filter(Boolean)
    // 本次交付要写的路径。普通工作区只要求这些路径没有别人的改动，托管集成树仍要求整体干净。
    let touched: string[] = []
    let written = false
    const stagedArgs = ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', headBefore, '--']
    try {
      const current = async () => {
        const [staged, merge, unchanged] = await Promise.all([
          (written ? runGit(root, stagedArgs, 60_000, readOnlyGitEnv()) : run('核对暂存区', root, stagedArgs, readOnlyGitEnv())),
          runGit(root, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, readOnlyGitEnv()),
          refsStillCurrent()
        ])
        if (!unchanged || !await ownsTarget() || (await branchHead(root, ref)) !== saved) {
          return refuse('来源、目标或交付快照已变化，请重新审查', { targetBranch, stale: true })
        }
        if (merge.code !== 1) return refuse('检测到其他合并操作，请检查工作区', { targetBranch, stale: true })
        if (!staged.ok) return incomplete('核对暂存区', staged)
        const stagedPaths = names(staged.stdout)
        if (managed) return stagedPaths.length ? dirty(stagedPaths) : undefined
        const overlap = overlappingPaths(touched, stagedPaths)
        return overlap.length ? dirty(overlap) : undefined
      }
      const initialFailure = await current()
      if (initialFailure) return initialFailure
      const loadIndex = () => privateGit('读取目标版本', ['read-tree', previous])
      const loaded = await loadIndex()
      if (!loaded.ok) return incomplete('读取目标版本', loaded)
      const scoped = (tracked: string[], added: string[], removed: string[] = []) => changedPaths(root, tracked, added, new Set(removed), privateGit)
      if (managed) {
        // 托管集成树由应用独占，仍要求整体干净
        const refreshed = await privateGit('核对集成工作树', ['update-index', '-q', '--refresh'])
        if (!refreshed.ok && refreshed.code !== 1) return incomplete('核对集成工作树', refreshed)
        const [changed, untracked] = await Promise.all([
          privateGit('核对集成工作树', ['diff-files', '--no-ext-diff', '--name-only', '-z', '--']),
          privateGit('核对集成工作树', ['ls-files', '--others', '--exclude-standard', '-z'])
        ])
        if (!changed.ok || !untracked.ok) return incomplete('核对集成工作树', changed.ok ? untracked : changed)
        const local = [...names(changed.stdout), ...names(untracked.stdout).filter(name => !isExcludedUntrackedArtifact(name))]
        if (local.length) return dirty(local)
      } else if (saved) {
        const delivered = await privateGit('核对上次交付', ['diff-tree', '-r', '--no-renames', '--name-status', '-z', headBefore, saved, '--'])
        if (!delivered.ok) return incomplete('核对上次交付', delivered)
        const { tracked, removed } = splitStatus(delivered.stdout)
        const local = await scoped(tracked, removed)
        if ('failed' in local) return incomplete('核对上次交付', local.failed)
        if (local.paths.length) {
          // 上次交付涉及的文件已全部还原到 HEAD：改以 HEAD 为起点，否则仍接着上次的快照
          const original = await privateGit('核对上次交付', ['diff-tree', '-r', '--no-renames', '--name-status', '-z', saved, headBefore, '--'])
          if (!original.ok) return incomplete('核对上次交付', original)
          previous = headBefore
          const reloaded = await loadIndex()
          if (!reloaded.ok) return incomplete('读取目标版本', reloaded)
          const before = splitStatus(original.stdout)
          const restored = await scoped(before.tracked, before.removed)
          if ('failed' in restored) return incomplete('核对上次交付', restored.failed)
          if (restored.paths.length) {
            previous = saved
            const resumed = await loadIndex()
            if (!resumed.ok) return incomplete('读取目标版本', resumed)
          }
        }
      }
      if (await isBranchAncestor(root, sourceHead, previous)) {
        return { ok: true, advanced: false, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha: previous, message: '' }
      }
      const replay = options.replayBaseSha
      if (replay && (!/^[0-9a-f]{40,64}$/.test(replay) || !await isBranchAncestor(root, replay, sourceHead))) return refuse('子单回放基线已变化', { stale: true })
      const resolvedAgainstSnapshot = replay && saved && previous === saved && await isBranchAncestor(root, previous, sourceHead)
      const merged = await privateGit('计算合并结果', ['merge-tree', '--write-tree', '--name-only', '-z', ...(replay && !resolvedAgainstSnapshot ? [`--merge-base=${replay}`] : []), previous, sourceHead])
      const [tree, ...records] = merged.stdout.split('\0')
      const conflictFiles = records.slice(0, records.indexOf('')).filter(Boolean)
      // 退出码 1 且给出了合并树才是冲突，其余都算没跑完
      const conflict = merged.code === 1 && /^[0-9a-f]{40,64}$/.test(tree)
      const mergeFailure = await current()
      if (mergeFailure) return mergeFailure
      if (conflict && !options.keepConflict) return refuse(`应用冲突：${conflictFiles.join('、')}`, { targetBranch, conflict, conflictFiles })
      if ((!merged.ok && !conflict) || !/^[0-9a-f]{40,64}$/.test(tree)) return incomplete('计算合并结果', merged)
      if (conflict) {
        const markers = await privateGit('核对冲突标记', ['grep', '-I', '-l', '-z', '-e', '^<<<<<<< ', tree, '--'])
        const paths = new Set(markers.stdout.split('\0').map(name => name.slice(tree.length + 1)))
        if (!markers.ok || !conflictFiles.length || conflictFiles.some(name => !paths.has(name))) {
          return refuse('冲突无法完整表示为文本标记，已保留来源', { targetBranch, conflict, conflictFiles })
        }
      }
      const beforeTree = await branchHead(root, `${previous}^{tree}`)
      const modes = await privateGit('列出改动', ['diff-tree', '--raw', '--no-renames', '--ignore-submodules=none', '-r', '-z', beforeTree, tree, '--'])
      if (!modes.ok) return incomplete('列出改动', modes)
      if (/(?:^|\0):(?:160000 |\d{6} 160000 )/.test(modes.stdout)) {
        return refuse('无法安全应用子模块指针或核对文件类型，已保留来源', { targetBranch, stale: true })
      }
      touched = modes.stdout.split('\0').filter((_, index) => index % 2 === 1)
      {
        const kinds = { A: [] as string[], M: [] as string[], D: [] as string[] }
        const records = modes.stdout.split('\0')
        for (let i = 0; i + 1 < records.length; i += 2) {
          const kind = records[i].slice(-1)
          kinds[kind === 'A' || kind === 'D' ? kind : 'M'].push(records[i + 1])
        }
        const local = await scoped([...kinds.M, ...kinds.D], kinds.A, kinds.D)
        if ('failed' in local) return incomplete('核对本次涉及的文件', local.failed)
        if (local.paths.length) return dirty(local.paths)
      }
      const changed = tree !== beforeTree
      const patch = path.join(directory, 'delivery.patch')
      if (changed) {
        const diff = await privateGit('生成补丁', ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, beforeTree, tree, '--'])
        if (!diff.ok) return incomplete('生成补丁', diff)
      }
      const snapshot = await privateGit('保存交付快照', [...AGENT_GIT_IDENTITY, 'commit-tree', tree, '-p', previous, '-p', sourceHead, '-m', 'agentdeck: workspace snapshot'])
      if (!snapshot.ok) return incomplete('保存交付快照', snapshot)
      const deliverySha = snapshot.stdout.trim()
      const observeDelivery = changed && !conflict && options.taskId
        ? await observeCheckpointDelivery({
          root, repoDir: managed?.repoDir, gitDir: (await git(root, ['rev-parse', '--absolute-git-dir'], 15000, readOnlyGitEnv())).trim(),
          names: touched, source: sourceHead, sourceBranch, targetTaskId: options.taskId, targetGeneration: managed?.generationId,
          branch: targetBranch, previous, replay
        }) : undefined
      const writeFailure = await current()
      if (writeFailure) return writeFailure
      if (managed && !conflict) {
        const updated = await runGit(root, ['read-tree', '-m', '-u', headBefore, tree], await planGitOpTimeout(root, 'merge'), undefined, true)
        const seal = updated.ok ? observeDelivery?.(deliverySha) : undefined
        if (!updated.ok || !await ownsTarget() || !await refsStillCurrent()) return refuse('集成工作树更新失败，已保留来源', { targetBranch, stale: true })
        const moved = await settleGit(['update-ref', '--no-deref', `refs/heads/${targetBranch}`, deliverySha, headBefore])
        if (!moved.ok) return refuse('集成分支已变化，已保留来源', { targetBranch, stale: true })
        seal?.()
        return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: deliverySha, deliverySha, message: '' }
      }
      if (changed) {
        const failure = await publishDelivery(root, modes.stdout, patch, env, run, incomplete, expired, current)
        if (failure) return typeof failure === 'string' ? refuse(failure, { targetBranch, stale: true }) : failure
      }
      written = true
      if (conflict) return refuse('已按请求将冲突内容写入工作区，未提交', { targetBranch, conflict, conflictFiles, keptConflict: true })
      const seal = observeDelivery?.(deliverySha)
      const result = await settleGit(['write-tree'])
      if (!result.ok || result.stdout.trim() !== tree || await current()) return refuse('应用后校验失败，请检查工作区，来源已保留', { targetBranch, stale: true })
      const recorded = await settleGit(['update-ref', '--no-deref', ref, deliverySha, saved || '0'.repeat(headBefore.length)])
      if (!recorded.ok) return refuse('工作区已应用，但恢复记录写入失败，来源已保留', { targetBranch, stale: true })
      seal?.()
      return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha, message: '' }
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }).then(finish)
}
