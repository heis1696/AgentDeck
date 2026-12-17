import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { promisify } from 'node:util'
import path from 'node:path'
import {
  parsePorcelainV2Z,
  sanitizeGitOutput,
  type GitChangedFileSummary,
  type GitIntegrationWorktreeItem,
  type GitIntegrationsData,
  type GitMergeIntegrationData,
  type GitMergeIntegrationInput,
  type GitUiErrorCode,
  type GitUiResult,
  type ParsedPorcelainV2
} from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { Task } from '../../shared/types'
import { inspectWorktrees, isIntegrationBranch, worktreeInPool, worktreeOwnerTaskId } from '../git'
import type { TaskMergeToBaseOptions } from '../auto-merge'
import type { IssueStore } from '../issue-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'
import { runGitStream } from './exec'
import type { GitOutput } from './output'

type Preflight = Pick<GitIntegrationWorktreeItem, 'preflight' | 'preflightReason' | 'preflightConflicts' | 'mergeBaseSha'>
const PREFLIGHT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const preflightExec = promisify(execFile)

/** Runs merge-tree in a disposable object store, with no repository or user merge drivers. */
export async function inspectIntegrationHistory(root: string, target: string, source: string): Promise<Preflight> {
  const unknown: Preflight = { preflight: 'unknown', preflightReason: '无法可靠预检该合并' }
  if (!PREFLIGHT_OID.test(target) || !PREFLIGHT_OID.test(source)) return unknown
  const options = { timeoutMs: 5000, maxBytes: 1024 * 1024 }
  const base = await runGitStream(root, ['merge-base', '--all', target, source], options)
  const bases = base.ok && !base.truncated ? base.stdout.trim().split(/\s+/) : []
  if (bases.length !== 1 || !PREFLIGHT_OID.test(bases[0])) return unknown
  const mergeBaseSha = bases[0].toLowerCase()
  const ancestor = await runGitStream(root, ['merge-base', '--is-ancestor', source, target], options)
  if (ancestor.ok) return { preflight: 'merged', mergeBaseSha }
  if (ancestor.code !== 1 || ancestor.truncated) return { ...unknown, mergeBaseSha }
  const trees = await Promise.all([target, source].map(ref => runGitStream(root, ['rev-parse', `${ref}^{tree}`], options)))
  if (trees.some(result => !result.ok || result.truncated || !PREFLIGHT_OID.test(result.stdout.trim()))) return { ...unknown, mergeBaseSha }
  if (trees[0].stdout.trim() === trees[1].stdout.trim()) return { preflight: 'identical', mergeBaseSha, preflightReason: '源与目标树相同，但提交历史尚未合入' }
  // Attributes can select custom merge drivers or change merge semantics. Do not simulate them.
  const files = await Promise.all([target, source, mergeBaseSha].map(ref => runGitStream(root, ['ls-tree', '-r', '--name-only', '-z', ref], options)))
  if (files.some(result => !result.ok || result.truncated || result.stdout.split('\0').some(name => name === '.gitattributes' || name.endsWith('/.gitattributes')))) return { ...unknown, mergeBaseSha, preflightReason: '仓库包含合并属性，无法安全模拟' }
  const config = await runGitStream(root, ['config', '--get-regexp', '^(merge\\.|core\\.attributesfile$)'], options)
  if (config.ok || config.code !== 1 || config.truncated) return { ...unknown, mergeBaseSha, preflightReason: '合并配置需人工核对，无法可靠模拟' }
  const common = await runGitStream(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], options)
  if (!common.ok || common.truncated || !path.isAbsolute(common.stdout.trim())) return { ...unknown, mergeBaseSha }
  const commonDir = common.stdout.trim()
  if (await stat(path.join(commonDir, 'info', 'attributes')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return { ...unknown, mergeBaseSha, preflightReason: '仓库包含本地合并属性，无法安全模拟' }
  let temporary = ''
  try {
    temporary = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-preflight-'))
    const emptyConfig = path.join(temporary, 'empty-config')
    await writeFile(emptyConfig, '')
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
    const run = (args: string[]) => preflightExec('git', args, { cwd: temporary, env, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true })
    const format = target.length === 64 ? ['--object-format=sha256'] : []
    await run(['init', '--bare', ...format, '.'])
    await mkdir(path.join(temporary, 'objects', 'info'), { recursive: true })
    await writeFile(path.join(temporary, 'objects', 'info', 'alternates'), path.join(commonDir, 'objects') + '\n')
    try {
      const result = await run(['-c', `core.attributesFile=${emptyConfig}`, 'merge-tree', '--write-tree', '-z', target, source])
      const tree = result.stdout.split('\0')[0].trim()
      if (!PREFLIGHT_OID.test(tree)) return { ...unknown, mergeBaseSha }
      return tree === trees[0].stdout.trim()
        ? { preflight: 'identical', mergeBaseSha, preflightReason: '模拟合并结果与目标树相同，但提交历史尚未合入' }
        : { preflight: 'clean', mergeBaseSha }
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; killed?: boolean }
      // merge-tree -z prints tree, then conflict stage records, then an empty field.
      if (failure.code !== 1 || failure.killed || typeof failure.stdout !== 'string') return { ...unknown, mergeBaseSha }
      const fields = failure.stdout.split('\0')
      if (!PREFLIGHT_OID.test(fields[0] || '')) return { ...unknown, mergeBaseSha }
      const conflicts = new Set<string>()
      for (const field of fields.slice(1)) {
        if (!field) break
        const match = /^[0-7]+ [0-9a-f]+ [123]\t([\s\S]+)$/i.exec(field)
        if (!match) return { ...unknown, mergeBaseSha }
        conflicts.add(match[1])
      }
      return conflicts.size ? { preflight: 'conflict', mergeBaseSha, preflightConflicts: [...conflicts] } : { ...unknown, mergeBaseSha }
    }
  } catch {
    return { ...unknown, mergeBaseSha }
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

export interface IntegrationDeps {
  store: Pick<TaskStore, 'list' | 'get'>
  issueStore: Pick<IssueStore, 'get'>
  runner: Pick<TaskRunner, 'mergeTaskToBase'>
  output: GitOutput
}

const READ_LIMIT = 32 * 1024 * 1024
const CONCURRENCY = 4
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const IGNORED_UNTRACKED_SEGMENTS = new Set(['__pycache__', 'node_modules', 'dist', 'build'])

class ReadError extends Error {
  constructor(message: string, readonly code: GitUiErrorCode, readonly outputId?: string) {
    super(message)
  }
}

async function mapLimited<Input, Output>(values: readonly Input[], transform: (value: Input) => Promise<Output>): Promise<Output[]> {
  const results = new Array<Output>(values.length)
  let next = 0
  let failed = false
  let failure: unknown
  const workers = Array.from({ length: Math.min(CONCURRENCY, values.length) }, async () => {
    while (!failed && next < values.length) {
      const index = next++
      try {
        results[index] = await transform(values[index])
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
      }
    }
  })
  await Promise.all(workers)
  if (failed) throw failure
  return results
}

async function gitRead(_deps: IntegrationDeps, repoDir: string, cwd: string, args: string[]): Promise<string> {
  const result = await runGitStream(cwd, args, { repoDir, maxBytes: READ_LIMIT })
  if (!result.ok || result.truncated) {
    const detail = result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'
    const code: GitUiErrorCode = /not a git repository/i.test(detail) ? 'not-a-repo'
      : /timed?\s*out|timeout/i.test(detail) ? 'timeout' : 'git-failed'
    throw new ReadError(sanitizeGitOutput(detail), code, result.outputId)
  }
  return result.stdout
}

async function hasMergeHead(_deps: IntegrationDeps, repoDir: string): Promise<boolean> {
  const result = await runGitStream(repoDir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
    repoDir, maxBytes: READ_LIMIT
  })
  if (result.truncated || (!result.ok && result.code !== 1)) {
    const detail = result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || '无法检查合并状态'
    throw new ReadError(sanitizeGitOutput(detail), /timed?\s*out|timeout/i.test(detail) ? 'timeout' : 'git-failed', result.outputId)
  }
  return result.ok && !!result.stdout.trim()
}

async function commonDirKey(cwd: string): Promise<string | undefined> {
  const result = await runGitStream(cwd, ['rev-parse', '--git-common-dir'])
  if (!result.ok || result.truncated || !result.stdout.trim()) return undefined
  try {
    return sharedPathKey(await realpath(path.resolve(cwd, result.stdout.trim())))
  } catch {
    return undefined
  }
}

function parseBranches(raw: string): Map<string, string> {
  const branches = new Map<string, string>()
  for (const line of raw.split('\n')) {
    if (!line) continue
    const fields = line.replace(/\r$/, '').split('\0')
    if (fields.length !== 2 || !fields[0] || !OID_PATTERN.test(fields[1])) {
      throw new ReadError('无法解析本地分支列表', 'git-failed')
    }
    branches.set(fields[0], fields[1].toLowerCase())
  }
  return branches
}

function parseChangedFiles(raw: string): GitChangedFileSummary[] {
  if (!raw) return []
  const fields = raw.split('\0')
  if (fields.pop() !== '') throw new ReadError('文件清单不完整', 'git-failed')
  const files: GitChangedFileSummary[] = []
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]
    if (!/^[A-Z][0-9]*$/.test(status) || index >= fields.length) {
      throw new ReadError('无法解析文件清单', 'git-failed')
    }
    let filePath = fields[index++]
    if (status.startsWith('R') || status.startsWith('C')) {
      if (index >= fields.length) throw new ReadError('重命名文件清单不完整', 'git-failed')
      filePath = fields[index++]
    }
    if (!filePath) throw new ReadError('文件清单包含空路径', 'git-failed')
    files.push({ status, path: filePath })
  }
  return files
}

function ignoredUntracked(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return normalized.endsWith('.pyc') || normalized.split('/').some((segment) => IGNORED_UNTRACKED_SEGMENTS.has(segment))
}

function isDirty(status: ParsedPorcelainV2): boolean {
  return status.staged.length > 0 || status.unstaged.length > 0
    || status.untracked.some((entry) => !ignoredUntracked(entry.path))
}

function withWorktreeChanges(files: GitChangedFileSummary[], status: ParsedPorcelainV2): GitChangedFileSummary[] {
  const byPath = new Map(files.map((file) => [file.path, file]))
  for (const entry of [...status.staged, ...status.unstaged, ...status.untracked]) {
    const code = entry.conflicted ? 'U' : entry.untracked ? '?' : entry.unstaged || entry.staged
    if (entry.origPath) byPath.delete(entry.origPath)
    if (code) byPath.set(entry.path, { status: code, path: entry.path })
  }
  return [...byPath.values()]
}

function appendNote(...notes: Array<string | undefined>): string | undefined {
  const text = notes.filter(Boolean).join('；')
  return text || undefined
}

function taskDetails(deps: IntegrationDeps, task: Task | undefined, taskId: string): Pick<GitIntegrationWorktreeItem, 'taskId' | 'issueId' | 'issueIdentifier' | 'taskTitle' | 'taskStatus'> {
  const issue = task?.issueId ? deps.issueStore.get(task.issueId) : undefined
  return {
    taskId,
    ...(task?.issueId ? { issueId: task.issueId } : {}),
    ...(issue?.identifier ? { issueIdentifier: issue.identifier } : {}),
    taskTitle: task?.title || taskId,
    taskStatus: task?.status || 'unknown'
  }
}

function isActiveTask(task: Task | undefined): boolean {
  return task?.status === 'running' || task?.status === 'queued'
}

function taskRecency(task: Task): number {
  const withUpdated = task as Task & { updatedAt?: number }
  return withUpdated.updatedAt ?? task.endedAt ?? task.startedAt ?? task.createdAt ?? 0
}

function isPreferredIntegrationTask(candidate: Task, current: Task): boolean {
  const candidateActive = isActiveTask(candidate)
  const currentActive = isActiveTask(current)
  if (candidateActive !== currentActive) return candidateActive
  const candidatePhase = candidate.phaseIndex ?? -1
  const currentPhase = current.phaseIndex ?? -1
  if (candidatePhase !== currentPhase) return candidatePhase > currentPhase
  const candidateTime = taskRecency(candidate)
  const currentTime = taskRecency(current)
  if (candidateTime !== currentTime) return candidateTime > currentTime
  return candidate.continuesFrom === current.id && current.continuesFrom !== candidate.id
}

function pendingSources(task: Task): string[] {
  const record = task.integration
  if (!record) return []
  if (record.pendingBranches?.length) return record.pendingBranches.filter(Boolean)
  return record.mode !== 'merged_to_base' && record.branch && isIntegrationBranch(record.branch) ? [record.branch] : []
}

export async function countPendingIntegrations(root: string, common: string, tasks: readonly Task[]) {
  const candidates = tasks.filter(task => pendingSources(task).length)
  if (!candidates.length) return 0
  const head = (await readFile(path.join(common, 'HEAD'), 'utf8')).trim().match(/^ref: refs\/heads\/(.+)$/)?.[1]
  if (!head || isIntegrationBranch(head)) return 0
  const refs = await runGitStream(root, ['for-each-ref', '--no-merged', 'HEAD', '--format=%(refname:strip=2)', 'refs/heads/'], { maxBytes: READ_LIMIT })
  if (!refs.ok || refs.truncated) return undefined
  const unmerged = new Set(refs.stdout.split(/\r?\n/).filter(Boolean))
  const dirs = new Map<string, string[]>()
  for (const task of candidates) {
    const sources = pendingSources(task).filter(branch => unmerged.has(branch))
    const dir = task.worktree?.repoDir || task.workdir
    if (!dir || !sources.length) continue
    if (!dirs.has(dir)) dirs.set(dir, [])
    dirs.get(dir)!.push(...sources)
  }
  const branches = new Set<string>()
  await mapLimited([...dirs], async ([dir, sources]) => {
    const actual = await realpath(dir).catch(() => path.resolve(dir))
    if (sharedPathKey(actual) === sharedPathKey(root) || await commonDirKey(dir) === sharedPathKey(common)) {
      for (const branch of sources) branches.add(branch)
    }
  })
  return branches.size
}

export async function getIntegrations(deps: IntegrationDeps, repoDir: string, mode?: 'summary'): Promise<GitUiResult<GitIntegrationsData>> {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    return { ok: false, code: 'bad-request', error: '仓库目录不能为空' }
  }
  try {
    const tasks = deps.store.list()
    const root = path.resolve(repoDir)
    const reads = [
      gitRead(deps, root, root, ['status', '--porcelain=v2', '--branch', '-z', mode === 'summary' ? '--untracked-files=normal' : '--untracked-files=all']),
      gitRead(deps, root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/']),
      gitRead(deps, root, root, ['rev-parse', '--git-common-dir']),
      inspectWorktrees(root, tasks),
      hasMergeHead(deps, root)
    ] as const
    const [statusText, branchesText, commonText, inspected, mergeInProgress] = await Promise.all(reads).catch(async (error) => {
      await Promise.allSettled(reads)
      throw error
    })
    const status = parsePorcelainV2Z(statusText, Number.MAX_SAFE_INTEGER)
    if (!status.branch && !status.detached) throw new ReadError('无法读取当前分支状态', 'git-failed')
    const commonKey = sharedPathKey(await realpath(path.resolve(root, commonText.trim())))
    const canonicalRoot = await realpath(root)
    const rootKey = sharedPathKey(canonicalRoot)
    const branches = parseBranches(branchesText)
    const inspectedOwners = new Set(inspected.map((item) => item.ownerTaskId).filter((owner): owner is string => !!owner))
    const candidates = tasks.filter((task) => task.integration || task.worktree || inspectedOwners.has(task.id) || branches.has(`agentdeck/task-${task.id}`))
    const dirs = [...new Set(candidates.map((task) => task.worktree?.repoDir || task.workdir).filter(Boolean))]
    const memberships = await mapLimited(dirs, async (dir) => {
      const actual = await realpath(dir).catch(() => path.resolve(dir))
      return sharedPathKey(actual) === rootKey || await commonDirKey(dir) === commonKey
    })
    const repoDirs = new Map(dirs.map((dir, index) => [dir, memberships[index]]))
    const repoTasks = new Map(candidates.filter((task) => repoDirs.get(task.worktree?.repoDir || task.workdir)).map((task) => [task.id, task]))
    const possibleTrees = inspected.filter((item) => item.ownerTaskId && item.kind !== 'pooled' && !worktreeInPool(root, item.path))
    const checkedTrees = await mapLimited(possibleTrees, async (tree) => {
      const actual = await realpath(tree.path).catch(() => '')
      if (!actual) return undefined
      const relative = path.relative(path.join(canonicalRoot, '.agentdeck-worktrees'), actual)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined
      if (await commonDirKey(tree.path) !== commonKey || worktreeInPool(root, tree.path)
        || await worktreeOwnerTaskId(tree.path) !== tree.ownerTaskId) return undefined
      return tree
    })
    const visibleInspected = checkedTrees.filter((tree) => tree !== undefined)
    const targetSha = status.headSha.toLowerCase()
    const summaries = new Map<string, Promise<{ aheadCount: number; changedFiles: GitChangedFileSummary[]; note?: string }>>()
    const summarize = (sourceSha: string): Promise<{ aheadCount: number; changedFiles: GitChangedFileSummary[]; note?: string }> => {
      if (!sourceSha || !targetSha || sourceSha === targetSha) return Promise.resolve({ aheadCount: 0, changedFiles: [] })
      let pending = summaries.get(sourceSha)
      if (!pending) {
        pending = (async () => {
          const count = await gitRead(deps, root, root, ['rev-list', '--count', `${targetSha}..${sourceSha}`])
          if (!/^\d+\s*$/.test(count)) throw new ReadError('无法解析领先提交数', 'git-failed')
          const aheadCount = Number(count.trim())
          if (!Number.isSafeInteger(aheadCount)) throw new ReadError('领先提交数超出安全范围', 'git-failed')
          if (mode === 'summary') return { aheadCount, changedFiles: [] }
          const diffArgs = ['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--find-renames']
          let diff: string
          let note: string | undefined
          try {
            diff = await gitRead(deps, root, root, [...diffArgs, `${targetSha}...${sourceSha}`, '--'])
          } catch (error) {
            if (!(error instanceof ReadError) || !/no merge base/i.test(error.message)) throw error
            diff = await gitRead(deps, root, root, [...diffArgs, targetSha, sourceSha, '--'])
            note = '源与目标没有共同祖先；文件清单按双端快照比较，受控合入可能失败'
          }
          return { aheadCount, changedFiles: parseChangedFiles(diff), ...(note ? { note } : {}) }
        })()
        summaries.set(sourceSha, pending)
      }
      return pending
    }

    type Candidate = { taskId: string; branch: string; task?: Task; pending: boolean }
    const candidatesByBranch = new Map<string, Candidate>()
    for (const task of repoTasks.values()) {
      for (const branch of new Set(pendingSources(task))) {
        const existing = candidatesByBranch.get(branch)
        if (!existing?.task || isPreferredIntegrationTask(task, existing.task)) {
          candidatesByBranch.set(branch, { taskId: task.id, branch, task, pending: true })
        }
      }
    }
    for (const branch of branches.keys()) {
      if (!isIntegrationBranch(branch) || candidatesByBranch.has(branch)) continue
      const taskId = branch.slice('agentdeck/task-'.length)
      candidatesByBranch.set(branch, { taskId, branch, task: repoTasks.get(taskId), pending: false })
    }
    const integrationCandidates = [...candidatesByBranch.values()]

    const consumedTreeKeys = new Set<string>()
    const integrationItems = await mapLimited(integrationCandidates, async (candidate) => {
      const sourceSha = branches.get(candidate.branch) || ''
      const summary = await summarize(sourceSha)
      let matchingTree = visibleInspected.find((item) => item.branch === candidate.branch && !worktreeInPool(root, item.path))
      if (matchingTree && await worktreeOwnerTaskId(matchingTree.path) !== matchingTree.ownerTaskId) matchingTree = undefined
      let treeStatus: ParsedPorcelainV2 | undefined
      if (matchingTree) {
        const worktreeText = await gitRead(deps, root, matchingTree.path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
        if (worktreeInPool(root, matchingTree.path) || await worktreeOwnerTaskId(matchingTree.path) !== matchingTree.ownerTaskId) {
          matchingTree = undefined
        } else {
          const parsed = parsePorcelainV2Z(worktreeText, Number.MAX_SAFE_INTEGER)
          if (!parsed.branch && !parsed.detached) throw new ReadError('无法读取托管工作树状态', 'git-failed')
          treeStatus = parsed
          consumedTreeKeys.add(sharedPathKey(matchingTree.path))
        }
      }
      const activeTask = isActiveTask(candidate.task) || (matchingTree?.ownerTaskId ? isActiveTask(repoTasks.get(matchingTree.ownerTaskId)) : false)
      const hasWorktreeDirty = Boolean(treeStatus && (isDirty(treeStatus) || treeStatus.conflictFiles.length > 0))
      if ((!sourceSha || (targetSha && summary.aheadCount === 0)) && !hasWorktreeDirty && !activeTask) return undefined
      const preflight: Preflight = sourceSha && targetSha && summary.aheadCount === 0 ? { preflight: 'merged' }
        : candidate.pending && mode !== 'summary' ? await inspectIntegrationHistory(root, targetSha, sourceSha) : {}
      const changedFiles = treeStatus ? withWorktreeChanges(summary.changedFiles, treeStatus) : summary.changedFiles
      const note = appendNote(
        candidate.task?.integration?.note,
        !candidate.pending && !candidate.task?.integration ? '没有可用于受控合入的任务集成记录' : undefined,
        summary.note,
        targetSha && summary.aheadCount === 0 && hasWorktreeDirty ? '分支提交已合入当前分支，但托管工作树仍有未提交改动' : undefined,
        !targetSha ? '当前仓库没有可审查的目标提交' : undefined
      )
      const item: GitIntegrationWorktreeItem = {
        kind: 'integration',
        ...taskDetails(deps, candidate.task, candidate.taskId),
        branch: candidate.branch,
        sourceSha,
        targetBranch: status.branch,
        targetSha,
        aheadCount: summary.aheadCount,
        changedFiles,
        ...preflight,
        ...(treeStatus ? { worktreeDirty: hasWorktreeDirty } : {}),
        ...(matchingTree ? { worktreePath: matchingTree.path } : {}),
        ...(candidate.task?.integration?.mode ? { mode: candidate.task.integration.mode } : {}),
        ...(note ? { note } : {}),
        ...(treeStatus?.conflictFiles.length ? { conflictFiles: treeStatus.conflictFiles } : {}),
        needsMerge: candidate.pending && !!sourceSha && !!targetSha && !!status.branch && !isIntegrationBranch(status.branch) && preflight.preflight !== 'merged' && summary.aheadCount > 0,
        readOnly: true
      }
      return { item, priority: candidate.pending ? 0 : 3 }
    })

    const worktreeItems = await mapLimited(visibleInspected, async (tree) => {
      if (consumedTreeKeys.has(sharedPathKey(tree.path))) return undefined
      if (!tree.ownerTaskId || worktreeInPool(root, tree.path)) return undefined
      if (await commonDirKey(tree.path) !== commonKey || worktreeInPool(root, tree.path)) return undefined
      const worktreeText = await gitRead(deps, root, tree.path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
      if (worktreeInPool(root, tree.path) || await worktreeOwnerTaskId(tree.path) !== tree.ownerTaskId) return undefined
      const treeStatus = parsePorcelainV2Z(worktreeText, Number.MAX_SAFE_INTEGER)
      if (!treeStatus.branch && !treeStatus.detached) throw new ReadError('无法读取托管工作树状态', 'git-failed')
      const sourceSha = treeStatus.headSha.toLowerCase()
      const summary = await summarize(sourceSha)
      if (worktreeInPool(root, tree.path) || await worktreeOwnerTaskId(tree.path) !== tree.ownerTaskId) return undefined
      const task = repoTasks.get(tree.ownerTaskId)
      const activeTask = isActiveTask(task)
      const changedFiles = withWorktreeChanges(summary.changedFiles, treeStatus)
      if (!activeTask && targetSha && summary.aheadCount === 0 && changedFiles.length === 0 && !treeStatus.conflictFiles.length) {
        return undefined
      }
      const note = appendNote(tree.reason, summary.note, !targetSha ? '当前仓库没有可审查的目标提交' : undefined)
      const item: GitIntegrationWorktreeItem = {
        kind: 'worktree',
        ...taskDetails(deps, task, tree.ownerTaskId),
        branch: treeStatus.branch || tree.branch || task?.worktree?.branch || '',
        sourceSha,
        targetBranch: status.branch,
        targetSha,
        aheadCount: summary.aheadCount,
        changedFiles,
        worktreePath: tree.path,
        ...(task?.integration?.mode ? { mode: task.integration.mode } : {}),
        ...(note ? { note } : {}),
        ...(treeStatus.conflictFiles.length ? { conflictFiles: treeStatus.conflictFiles } : {}),
        needsMerge: false,
        readOnly: true
      }
      return { item, priority: activeTask ? 1 : 2 }
    })
    const items = [...integrationItems, ...worktreeItems]
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .filter((entry) => entry.item.kind !== 'worktree' || !entry.item.worktreePath || !worktreeInPool(root, entry.item.worktreePath))
      .sort((left, right) => left.priority - right.priority || left.item.taskId.localeCompare(right.item.taskId) || left.item.branch.localeCompare(right.item.branch))
      .map((entry) => {
        if (entry.item.kind !== 'integration' || !entry.item.worktreePath || !worktreeInPool(root, entry.item.worktreePath)) return entry.item
        const { worktreePath: _worktreePath, ...item } = entry.item
        return item
      })
    return { ok: true, data: {
      repoDir: root, currentBranch: status.branch, currentHeadSha: targetSha, mainDirty: mergeInProgress || isDirty(status),
      ...(mode === 'summary' ? { summaryOnly: true, items: items.map(item => ({ ...item, changedFiles: [] })) } : { items })
    } }
  } catch (error) {
    if (error instanceof ReadError) {
      return { ok: false, code: error.code, error: error.message, ...(error.outputId ? { outputId: error.outputId } : {}) }
    }
    throw error
  }
}

export async function mergeIntegration(
  deps: IntegrationDeps,
  input: GitMergeIntegrationInput,
  beforeMerge: () => Promise<void>,
  onKeptConflict?: TaskMergeToBaseOptions['onKeptConflict']
): Promise<GitUiResult<GitMergeIntegrationData>> {
  if (!input || typeof input.taskId !== 'string' || !input.taskId.trim()
    || typeof input.expectedSourceSha !== 'string' || !OID_PATTERN.test(input.expectedSourceSha)
    || typeof input.expectedTargetSha !== 'string' || !OID_PATTERN.test(input.expectedTargetSha)
    || (input.strategy !== undefined && input.strategy !== 'abort-on-conflict' && input.strategy !== 'keep-conflict-for-agent')
    || typeof beforeMerge !== 'function') {
    return { ok: false, code: 'bad-request', error: '任务、源提交、目标提交或合入策略无效' }
  }
  const task = deps.store.get(input.taskId)
  if (!task) return { ok: false, code: 'not-found', error: '任务不存在' }
  const candidateDir = task.worktree?.repoDir || task.workdir
  let outputDir = candidateDir
  if (candidateDir) {
    const common = await runGitStream(candidateDir, ['rev-parse', '--git-common-dir'])
    if (common.ok && !common.truncated && common.stdout.trim()) outputDir = path.dirname(path.resolve(candidateDir, common.stdout.trim()))
  }
  const outputId = outputDir ? randomUUID() : undefined
  const started = Date.now()
  const record = (ok: boolean, message: string, finished: boolean) => {
    if (!outputId) return
    deps.output.record({
      id: outputId,
      repoDir: outputDir,
      ts: started,
      cmd: `AgentDeck merge-integration ${JSON.stringify(input.taskId)}`,
      durationMs: Date.now() - started,
      ok,
      code: finished ? (ok ? 0 : 1) : null,
      stdout: ok ? message : '',
      stderr: ok ? '' : message
    })
  }
  record(false, '', false)
  let result: Awaited<ReturnType<IntegrationDeps['runner']['mergeTaskToBase']>>
  try {
    result = await deps.runner.mergeTaskToBase(input.taskId, {
      expectedSourceSha: input.expectedSourceSha.toLowerCase(),
      expectedTargetSha: input.expectedTargetSha.toLowerCase(),
      expectedSourceBranch: input.expectedSourceBranch,
      expectedTargetBranch: input.expectedTargetBranch,
      onKeptConflict,
      ...(input.strategy ? { strategy: input.strategy } : {}),
      beforeMerge
    })
  } catch (error) {
    record(false, sanitizeGitOutput(error instanceof Error ? error.message : String(error)), true)
    throw error
  }
  const message = sanitizeGitOutput(result.note || result.error || (result.ok ? '合入完成' : '合入失败'))
  record(result.ok || result.keptConflictForAgent === true, message, true)
  if (result.ok || result.keptConflictForAgent) {
    return {
      ok: true,
      data: {
        taskId: input.taskId,
        mergedCount: result.mergedCount ?? 0,
        targetBranch: result.targetBranch || '',
        ...(result.headSha ? { headSha: result.headSha } : {}),
        ...(result.conflict ? { conflict: true } : {}),
        ...(result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}),
        ...(result.dirty ? { dirty: true } : {}),
        ...(result.keptConflictForAgent ? { keptConflictForAgent: true } : {}),
        message
      },
      ...(outputId ? { outputId } : {})
    }
  }
  const code: GitUiErrorCode = result.stale ? 'stale-ref' : result.conflict ? 'conflict' : result.dirty ? 'dirty-worktree' : 'git-failed'
  const error = result.abortFailed && !/中止失败|abort.*fail/i.test(message)
    ? `${message}；合并中止失败，请立即检查工作区` : message
  return {
    ok: false,
    code,
    error,
    ...(result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}),
    ...(outputId ? { outputId } : {})
  }
}
