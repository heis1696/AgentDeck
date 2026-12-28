// 把交付分支应用到主工作区，并记录与比对已交付快照。
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { git, readOnlyGitEnv, runGit, gitError, gitPerfArgs, runGitWithLockRetry, AGENT_GIT_IDENTITY } from './exec'
import { sameWorktreePath, isWithin } from './paths'
import { branchHead, probeCurrentBranch, isBranchAncestor, isIntegrationBranch } from './repo'
import { resolveManagedWorktree } from './worktree-metadata'
import { planGitOpTimeout } from './scale'
import { withWorktreePathLock } from './locks'
import { isExcludedUntrackedArtifact, worktreeDirty } from './worktree-remove'
import { normalizeRepoFilePath } from './diff'
import { hasUnsafeCheckoutOverlap } from './merge'
import { observeCheckpointDelivery } from '../checkpoint-code-receipt'

export interface WorkdirMergeResult {
  deliverySha?: string
  ok: boolean
  advanced: boolean
  conflict: boolean
  dirty: boolean
  stale?: boolean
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

async function publishDelivery(root: string, raw: string, patch: string, env: NodeJS.ProcessEnv, timeout: number, validate: () => Promise<WorkdirMergeResult | undefined>): Promise<string | undefined> {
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
      const modes = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [AMD]$/.exec(records[index])
      if (!modes || !name || normalizeRepoFilePath(name) !== name || /(^|\/)\.git(\/|$)/i.test(name)
        || ![modes[1], modes[2]].every(mode => ['000000', '100644', '100755'].includes(mode))) return '文件类型或路径无法安全写入，已保留来源'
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
    const refreshed = await runGit(staging, ['update-index', '--ignore-missing', '--refresh'], timeout, stagingEnv, true)
    if (!refreshed.ok) return gitError(refreshed)
    const applied = await runGit(staging, [...gitPerfArgs(false), 'apply', '--index', '--whitespace=nowarn', '--', patch], timeout, stagingEnv, true)
    if (!applied.ok) return gitError(applied)
    await fs.promises.writeFile(path.join(journal, 'files.json'), JSON.stringify(entries), { flag: 'wx' })
    const invalid = await validate()
    if (invalid) return invalid.message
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

function deliveryRef(root: string, branch: string, head: string, taskId: string): string {
  const key = createHash('sha256').update(JSON.stringify([root, branch, head, taskId])).digest('hex')
  return `refs/agentdeck/staging/${key}`
}

export async function matchesWorkspaceDelivery(dir: string, branch: string, head: string, taskId: string): Promise<boolean> {
  const root = (await git(dir, ['rev-parse', '--show-toplevel'], 15000, readOnlyGitEnv())).trim()
  if (!root || !branch || !head || !taskId) return false
  const saved = await branchHead(root, deliveryRef(root, branch, head, taskId))
  if (!saved) return false
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentdeck-preview-'))
  const env = { ...readOnlyGitEnv(), GIT_INDEX_FILE: path.join(directory, 'index') }
  try {
    if (!(await runGit(root, ['read-tree', saved], 30000, env)).ok) return false
    const refreshed = await runGit(root, ['update-index', '-q', '--refresh'], 30000, env)
    if (!refreshed.ok && refreshed.code !== 1) return false
    // 只核对本交付涉及的路径，其他 issue 或用户的改动不影响结论
    const [delivered, changed, extra] = await Promise.all([
      runGit(root, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', head, saved, '--'], 30000, env),
      runGit(root, ['diff-files', '--no-ext-diff', '--name-only', '-z', '--'], 30000, env),
      runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], 30000, env)
    ])
    if (!delivered.ok || !changed.ok || !extra.ok) return false
    const names = (raw: string) => raw.split('\0').filter(Boolean)
    const touched = names(delivered.stdout)
    return touched.length > 0 && !overlappingPaths(touched, [...names(changed.stdout), ...names(extra.stdout)]).length
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

export async function mergeBranchIntoWorkdir(
  targetDir: string,
  sourceBranch: string,
  options: { expectedBranch?: string; expectedSourceSha?: string; expectedTargetSha?: string; keepConflict?: boolean; taskId?: string; replayBaseSha?: string; managedTarget?: WorktreeInfo } = {}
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
  return withWorktreePathLock(targetDir, async () => {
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
    const timeout = await planGitOpTimeout(root, 'merge')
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
    const privateGit = (args: string[]) => runGit(root, [...gitPerfArgs(false), ...args], timeout, env, true)
    const dirty = (files: string[] = []) => refuse(files.length
      ? `工作区中 ${files.slice(0, 5).join('、')}${files.length > 5 ? ` 等 ${files.length} 个文件` : ''} 有未提交改动，与本次交付重叠，已停止应用`
      : '工作区或暂存区有其他改动，已停止应用', { targetBranch, dirty: true, ...(files.length ? { overlapFiles: files } : {}) })
    const names = (raw: string) => raw.split('\0').filter(Boolean)
    // 本次交付要写的路径。普通工作区只要求这些路径没有别人的改动，托管集成树仍要求整体干净。
    let touched: string[] = []
    try {
      const current = async () => {
        const [staged, merge, unchanged] = await Promise.all([
          runGit(root, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', headBefore, '--'], timeout, readOnlyGitEnv()),
          runGit(root, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, readOnlyGitEnv()),
          refsStillCurrent()
        ])
        if (!unchanged || !await ownsTarget() || (await branchHead(root, ref)) !== saved) {
          return refuse('来源、目标或交付快照已变化，请重新审查', { targetBranch, stale: true })
        }
        if (merge.code !== 1) return refuse('检测到其他合并操作，请检查工作区', { targetBranch, stale: true })
        if (!staged.ok) return dirty()
        const stagedPaths = names(staged.stdout)
        if (managed) return stagedPaths.length ? dirty(stagedPaths) : undefined
        const overlap = overlappingPaths(touched, stagedPaths)
        return overlap.length ? dirty(overlap) : undefined
      }
      const localChanges = async (): Promise<string[] | undefined> => {
        const refreshed = await privateGit(['update-index', '-q', '--refresh'])
        if (!refreshed.ok && refreshed.code !== 1) return undefined
        const [changed, untracked] = await Promise.all([
          privateGit(['diff-files', '--no-ext-diff', '--name-only', '-z', '--']),
          privateGit(['ls-files', '--others', '--exclude-standard', '-z'])
        ])
        if (!changed.ok || !untracked.ok) return undefined
        return [...names(changed.stdout), ...names(untracked.stdout).filter(name => !isExcludedUntrackedArtifact(name))]
      }
      const initialFailure = await current()
      if (initialFailure) return initialFailure
      if (!(await privateGit(['read-tree', previous])).ok) return dirty()
      let local = await localChanges()
      if (!local) return dirty()
      if (local.length && saved) {
        // 上次交付已被用户整体还原：改以 HEAD 为起点
        const clean = await worktreeDirty(root)
        if (clean.ok && !clean.dirty) {
          previous = headBefore
          if (!(await privateGit(['read-tree', previous])).ok) return dirty()
          local = await localChanges()
          if (!local) return dirty()
        }
      }
      if (managed && local.length) return dirty(local)
      if (await isBranchAncestor(root, sourceHead, previous)) {
        return { ok: true, advanced: false, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha: previous, message: '' }
      }
      const replay = options.replayBaseSha
      if (replay && (!/^[0-9a-f]{40,64}$/.test(replay) || !await isBranchAncestor(root, replay, sourceHead))) return refuse('子单回放基线已变化', { stale: true })
      const resolvedAgainstSnapshot = replay && saved && previous === saved && await isBranchAncestor(root, previous, sourceHead)
      const merged = await privateGit(['merge-tree', '--write-tree', '--name-only', '-z', ...(replay && !resolvedAgainstSnapshot ? [`--merge-base=${replay}`] : []), previous, sourceHead])
      const [tree, ...records] = merged.stdout.split('\0')
      const conflictFiles = records.slice(0, records.indexOf('')).filter(Boolean)
      const conflict = merged.code === 1
      const mergeFailure = await current()
      if (mergeFailure) return mergeFailure
      if (conflict && !options.keepConflict) return refuse(`应用冲突：${conflictFiles.join('、')}`, { targetBranch, conflict, conflictFiles })
      if ((!merged.ok && !conflict) || !/^[0-9a-f]{40,64}$/.test(tree)) return refuse(gitError(merged), { targetBranch })
      if (conflict) {
        const markers = await privateGit(['grep', '-I', '-l', '-z', '-e', '^<<<<<<< ', tree, '--'])
        const paths = new Set(markers.stdout.split('\0').map(name => name.slice(tree.length + 1)))
        if (!markers.ok || !conflictFiles.length || conflictFiles.some(name => !paths.has(name))) {
          return refuse('冲突无法完整表示为文本标记，已保留来源', { targetBranch, conflict, conflictFiles })
        }
      }
      const beforeTree = await branchHead(root, `${previous}^{tree}`)
      const modes = await privateGit(['diff-tree', '--raw', '--no-renames', '--ignore-submodules=none', '-r', '-z', beforeTree, tree, '--'])
      if (!modes.ok || /(?:^|\0):(?:160000 |\d{6} 160000 )/.test(modes.stdout)) {
        return refuse('无法安全应用子模块指针或核对文件类型，已保留来源', { targetBranch, stale: true })
      }
      touched = modes.stdout.split('\0').filter((_, index) => index % 2 === 1)
      const overlap = overlappingPaths(touched, local)
      if (overlap.length) return dirty(overlap)
      if (!beforeTree || await hasUnsafeCheckoutOverlap(root, beforeTree, tree, timeout, env)) return dirty()
      const changed = tree !== beforeTree
      const patch = path.join(directory, 'delivery.patch')
      if (changed) {
        const diff = await privateGit(['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, beforeTree, tree, '--'])
        if (!diff.ok) return refuse(gitError(diff), { targetBranch })
      }
      const snapshot = await privateGit([...AGENT_GIT_IDENTITY, 'commit-tree', tree, '-p', previous, '-p', sourceHead, '-m', 'agentdeck: workspace snapshot'])
      if (!snapshot.ok) return refuse(gitError(snapshot), { targetBranch })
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
        const updated = await runGit(root, ['read-tree', '-m', '-u', headBefore, tree], timeout, undefined, true)
        const seal = updated.ok ? observeDelivery?.(deliverySha) : undefined
        if (!updated.ok || !await ownsTarget() || !await refsStillCurrent()) return refuse('集成工作树更新失败，已保留来源', { targetBranch, stale: true })
        const moved = await privateGit(['update-ref', '--no-deref', `refs/heads/${targetBranch}`, deliverySha, headBefore])
        if (!moved.ok) return refuse('集成分支已变化，已保留来源', { targetBranch, stale: true })
        seal?.()
        return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: deliverySha, deliverySha, message: '' }
      }
      if (changed) {
        const failure = await publishDelivery(root, modes.stdout, patch, env, timeout, current)
        if (failure) return refuse(failure, { targetBranch, stale: true })
      }
      if (conflict) return refuse('已按请求将冲突内容写入工作区，未提交', { targetBranch, conflict, conflictFiles, keptConflict: true })
      const seal = observeDelivery?.(deliverySha)
      const result = await privateGit(['write-tree'])
      if (!result.ok || result.stdout.trim() !== tree || await current()) return refuse('应用后校验失败，请检查工作区，来源已保留', { targetBranch, stale: true })
      const recorded = await privateGit(['update-ref', '--no-deref', ref, deliverySha, saved || '0'.repeat(headBefore.length)])
      if (!recorded.ok) return refuse('工作区已应用，但恢复记录写入失败，来源已保留', { targetBranch, stale: true })
      seal?.()
      return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha, message: '' }
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  })
}
