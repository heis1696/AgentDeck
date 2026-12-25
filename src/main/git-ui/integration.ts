import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { promisify } from 'node:util'
import path from 'node:path'
import {
  parsePorcelainV2Z,
  sanitizeGitOutput,
  type GitChangedFileSummary,
  type GitDismissIntegrationData,
  type GitDismissIntegrationInput,
  type GitIntegrationWorktreeItem,
  type GitIntegrationsData,
  type GitMergeIntegrationData,
  type GitMergeIntegrationInput,
  type GitUiErrorCode,
  type GitUiResult,
  type ParsedPorcelainV2
} from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { readPorcelain } from './status'
import type { IntegrationInfo, Task } from '../../shared/types'
import {
  acquireWorktreeDeleteLock,
  deleteBranch,
  inspectWorktrees,
  isIntegrationBranch,
  isLegacyMislabeledIntegrationBranch,
  listWorktreeMetadata,
  matchesWorkspaceDelivery,
  reclaimWorktree,
  WORKTREE_POOL_OWNER,
  worktreeInPool,
  worktreeOwnerTaskId,
  worktreePathKey
} from '../git'
import type { TaskMergeToBaseOptions } from '../auto-merge'
import type { IssueStore } from '../issue-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'
import { runGitStream } from './exec'
import type { GitOutput } from './output'

type Preflight = Pick<GitIntegrationWorktreeItem, 'preflight' | 'preflightReason' | 'preflightConflicts' | 'mergeBaseSha'>
const PREFLIGHT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const PREFLIGHT_TIMEOUT_MS = 5000
const PREFLIGHT_MAX_BYTES = 1024 * 1024
const SQUASH_MAX_BYTES = 2 * 1024 * 1024
const SQUASH_MAX_COMMITS = 50
const CHERRY_LINE_PATTERN = /^([-+]) ([0-9a-f]{40}|[0-9a-f]{64})$/i
const PATCH_ID_LINE_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{64}) /i
const preflightExec = promisify(execFile)

async function hasNoMergesInRange(root: string, target: string, source: string): Promise<boolean> {
  const merges = await runGitStream(root, ['rev-list', '--merges', '--count', `${target}..${source}`], {
    timeoutMs: PREFLIGHT_TIMEOUT_MS,
    maxBytes: PREFLIGHT_MAX_BYTES
  })
  return merges.ok && !merges.truncated && merges.stdout.trim() === '0'
}

async function checkCherryEquivalent(root: string, target: string, source: string): Promise<boolean> {
  if (!PREFLIGHT_OID.test(target) || !PREFLIGHT_OID.test(source)) return false
  const cherry = await runGitStream(root, ['cherry', target, source], {
    timeoutMs: PREFLIGHT_TIMEOUT_MS,
    maxBytes: PREFLIGHT_MAX_BYTES
  })
  if (!cherry.ok || cherry.truncated) return false
  const rawLines = cherry.stdout.split(/\r?\n/)
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (!rawLines.length) return false
  let minusCount = 0
  let plusCount = 0
  for (const line of rawLines) {
    const match = CHERRY_LINE_PATTERN.exec(line)
    if (!match) return false
    if (match[1] === '-') minusCount++
    else plusCount++
  }
  if (minusCount < 1 || plusCount !== 0) return false
  return hasNoMergesInRange(root, target, source)
}

async function checkSquashEquivalent(root: string, target: string, source: string, mergeBaseSha: string): Promise<boolean> {
  try {
    if (!(await hasNoMergesInRange(root, target, source))) return false
    const diffOpts = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: SQUASH_MAX_BYTES, captureBuffer: true }
    const [sourceDiff, targetLog] = await Promise.all([
      runGitStream(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', mergeBaseSha, source], diffOpts),
      runGitStream(
        root,
        ['log', '--no-merges', `--max-count=${SQUASH_MAX_COMMITS}`, '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--format=commit %H', `${mergeBaseSha}..${target}`],
        diffOpts
      )
    ])
    if (!sourceDiff.ok || sourceDiff.truncated || !sourceDiff.stdoutBuffer?.length) return false
    if (!targetLog.ok || targetLog.truncated || !targetLog.stdoutBuffer?.length) return false
    const patchOpts = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: SQUASH_MAX_BYTES }
    const [sourcePatch, targetPatches] = await Promise.all([
      runGitStream(root, ['patch-id', '--stable'], { ...patchOpts, input: sourceDiff.stdoutBuffer }),
      runGitStream(root, ['patch-id', '--stable'], { ...patchOpts, input: targetLog.stdoutBuffer })
    ])
    if (!sourcePatch.ok || sourcePatch.truncated || !targetPatches.ok || targetPatches.truncated) return false
    const sourceMatch = PATCH_ID_LINE_PATTERN.exec(sourcePatch.stdout.trim())
    if (!sourceMatch) return false
    const sourcePatchId = sourceMatch[1].toLowerCase()
    for (const line of targetPatches.stdout.split(/\r?\n/)) {
      const match = PATCH_ID_LINE_PATTERN.exec(line.trim())
      if (match && match[1].toLowerCase() === sourcePatchId) return true
    }
    return false
  } catch {
    return false
  }
}

/** Runs merge-tree in a disposable object store, with no repository or user merge drivers. */
export async function inspectIntegrationHistory(root: string, target: string, source: string): Promise<Preflight> {
  const unknown: Preflight = { preflight: 'unknown', preflightReason: '无法可靠预检该合并' }
  if (!PREFLIGHT_OID.test(target) || !PREFLIGHT_OID.test(source)) return unknown
  const options = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: PREFLIGHT_MAX_BYTES }
  const base = await runGitStream(root, ['merge-base', '--all', target, source], options)
  const bases = base.ok && !base.truncated ? base.stdout.trim().split(/\s+/) : []
  if (bases.length !== 1 || !PREFLIGHT_OID.test(bases[0])) return unknown
  const mergeBaseSha = bases[0].toLowerCase()
  const ancestor = await runGitStream(root, ['merge-base', '--is-ancestor', source, target], options)
  if (ancestor.ok) return { preflight: 'merged', mergeBaseSha }
  if (ancestor.code !== 1 || ancestor.truncated) return { ...unknown, mergeBaseSha }
  if (await checkCherryEquivalent(root, target, source)) {
    return { preflight: 'equivalent', mergeBaseSha, preflightReason: '所有独有提交均已通过等价补丁同步到目标分支' }
  }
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
      if (!conflicts.size) return { ...unknown, mergeBaseSha }
      if (await checkSquashEquivalent(root, target, source, mergeBaseSha)) {
        return { preflight: 'equivalent', mergeBaseSha, preflightReason: '分支累计变更已通过等价提交同步到目标分支' }
      }
      return { preflight: 'conflict', mergeBaseSha, preflightConflicts: [...conflicts] }
    }
  } catch {
    return { ...unknown, mergeBaseSha }
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

export interface IntegrationDeps {
  store: Pick<TaskStore, 'list' | 'get'> & Partial<Pick<TaskStore, 'update' | 'claimGitOperation' | 'releaseGitOperation'>>
  issueStore: Pick<IssueStore, 'get'>
  runner: Pick<TaskRunner, 'mergeTaskToBase'> & Partial<Pick<TaskRunner, 'pushTask' | 'releaseWorktreeSessions'>>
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

async function gitRead(_deps: IntegrationDeps, repoDir: string, cwd: string, args: string[], pending?: ReturnType<typeof readPorcelain>): Promise<string> {
  const result = await (pending ?? runGitStream(cwd, args, { repoDir, maxBytes: READ_LIMIT }))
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
  if (!record || record.mode === 'dismissed') return []
  if (record.mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(record) && !record.pendingBranches?.length) return []
  if (record.pendingBranches?.length) return record.pendingBranches.filter(Boolean)
  return record.branch && isIntegrationBranch(record.branch) ? [record.branch] : []
}

function integrationRecordCoversBranch(task: Task, branch: string): boolean {
  const rec = task.integration
  if (!rec) return false
  if (rec.branch === branch) return true
  if (rec.pendingBranches?.includes(branch)) return true
  const sameBranchContext = task.worktree?.branch === branch
    || (isIntegrationBranch(branch) && branch === `agentdeck/task-${task.id}`)
  if (!sameBranchContext) return false
  // 若该任务记录指向另一条独立托管分支（如在共享树 A 上后继降级或弃用了分支 C），不得越界覆盖 A
  if (rec.branch && rec.branch !== branch && rec.branch.startsWith('agentdeck/')) return false
  if (rec.mode === 'dismissed') return true
  return rec.mode === 'merged_to_base' && !isIntegrationBranch(rec.branch)
}

function taskReferencesBranch(task: Task, branch: string): boolean {
  if (!branch) return false
  if (task.integration?.pendingBranches?.includes(branch)) return true
  if (task.integration?.branch === branch) return true
  if (task.worktree?.branch === branch) return true
  return isIntegrationBranch(branch) && branch === `agentdeck/task-${task.id}`
}

function pickPreferredTask(tasks: readonly Task[]): Task | undefined {
  let preferred: Task | undefined
  for (const task of tasks) {
    if (!preferred || isPreferredIntegrationTask(task, preferred)) preferred = task
  }
  return preferred
}

interface BranchCandidateResolution {
  task?: Task
  pending: boolean
  dismissed: boolean
}

function resolveBranchCandidate(branch: string, repoTasks: readonly Task[]): BranchCandidateResolution | undefined {
  const associated = repoTasks.filter((task) => taskReferencesBranch(task, branch))
  if (!associated.length) return undefined
  const integrationTasks = associated.filter((task) => integrationRecordCoversBranch(task, branch))
  const pendingTasks = associated.filter((task) => pendingSources(task).includes(branch))
  const preferredIntegration = pickPreferredTask(integrationTasks)
  const preferredPending = pickPreferredTask(pendingTasks)
  const preferredAssociated = pickPreferredTask(associated)
  const dismissed = Boolean(
    preferredIntegration?.integration?.mode === 'dismissed'
    || (integrationTasks.length > 0 && integrationTasks.every((task) => task.integration?.mode === 'dismissed'))
  )
  const closedByPreferred = Boolean(preferredIntegration && !pendingSources(preferredIntegration).includes(branch))
  const pending = !dismissed && !closedByPreferred && Boolean(preferredPending)
  const task = dismissed
    ? (preferredIntegration?.integration?.mode === 'dismissed' ? preferredIntegration : preferredAssociated)
    : pending
      ? preferredPending
      : (preferredIntegration ?? preferredAssociated)
  return { task, pending, dismissed }
}

async function filterRepoTasks(tasks: readonly Task[], rootKey: string, commonKey: string): Promise<Map<string, Task>> {
  const dirs = [...new Set(tasks.map((task) => task.worktree?.repoDir || task.workdir).filter(Boolean))]
  const memberships = await mapLimited(dirs, async (dir) => {
    // A missing historical directory cannot be a Git worktree. Avoid spawning Git for it.
    const actual = await realpath(dir).catch(() => undefined)
    return !!actual && (sharedPathKey(actual) === rootKey || await commonDirKey(actual) === commonKey)
  })
  const repoDirs = new Map(dirs.map((dir, index) => [dir, memberships[index]]))
  return new Map(tasks.filter((task) => repoDirs.get(task.worktree?.repoDir || task.workdir)).map((task) => [task.id, task]))
}

export async function countPendingIntegrations(root: string, common: string, tasks: readonly Task[]): Promise<number | undefined> {
  if (!tasks.some((task) => pendingSources(task).length > 0)) return 0
  const head = (await readFile(path.join(common, 'HEAD'), 'utf8')).trim().match(/^ref: refs\/heads\/(.+)$/)?.[1]
  if (!head || isIntegrationBranch(head)) return 0
  const [headProbe, refs] = await Promise.all([
    runGitStream(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { maxBytes: 1024 }),
    runGitStream(root, ['for-each-ref', '--no-merged', 'HEAD', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/'], { maxBytes: READ_LIMIT })
  ])
  if (headProbe.truncated || (!headProbe.ok && headProbe.code !== 1)) return undefined
  const targetSha = headProbe.ok ? headProbe.stdout.trim().toLowerCase() : ''
  if (!targetSha || !OID_PATTERN.test(targetSha)) return 0
  if (!refs.ok || refs.truncated) return undefined
  let unmerged: Map<string, string>
  try {
    unmerged = parseBranches(refs.stdout)
  } catch {
    return undefined
  }
  if (!unmerged.size) return 0

  const relevantCandidates = tasks.filter((task) => {
    for (const branch of unmerged.keys()) {
      if (taskReferencesBranch(task, branch)) return true
    }
    return false
  })
  if (!relevantCandidates.length) return 0

  const canonicalRoot = await realpath(root).catch(() => path.resolve(root))
  const canonicalCommon = await realpath(common).catch(() => path.resolve(common))
  const repoTasks = await filterRepoTasks(relevantCandidates, sharedPathKey(canonicalRoot), sharedPathKey(canonicalCommon))
  if (!repoTasks.size) return 0

  const repoTaskList = [...repoTasks.values()]
  const pendingBranches: Array<[string, string]> = []
  for (const [branch, sourceSha] of unmerged) {
    const resolved = resolveBranchCandidate(branch, repoTaskList)
    if (resolved?.pending) pendingBranches.push([branch, sourceSha])
  }
  if (!pendingBranches.length) return 0

  const preflights = await mapLimited(pendingBranches, ([, sourceSha]) => inspectIntegrationHistory(root, targetSha, sourceSha))
  return preflights.filter((p) => p.preflight !== 'merged' && p.preflight !== 'equivalent' && p.preflight !== 'identical').length
}

type SummaryProbe = ReturnType<typeof readPorcelain>

export async function getIntegrations(deps: IntegrationDeps, repoDir: string, mode?: 'summary', summary?: SummaryProbe | (() => SummaryProbe)): Promise<GitUiResult<GitIntegrationsData>> {
  // 兼容已启动的探针：参数检查或 store.list() 早退时也接住拒绝。正常读取仍等待原 Promise 并报告错误。
  if (summary && typeof summary !== 'function') void summary.catch(() => undefined)
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    return { ok: false, code: 'bad-request', error: '仓库目录不能为空' }
  }
  try {
    const tasks = deps.store.list()
    const root = path.resolve(repoDir)
    const pending = mode === 'summary' ? (typeof summary === 'function' ? summary() : summary) : undefined
    const reads = [
      gitRead(deps, root, root, ['status', '--porcelain=v2', '--branch', '-z', mode === 'summary' ? '--untracked-files=normal' : '--untracked-files=all'], pending),
      gitRead(deps, root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/']),
      gitRead(deps, root, root, ['rev-parse', '--git-common-dir']),
      inspectWorktrees(root, tasks, { measureSize: false }),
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
    const repoTasks = await filterRepoTasks(candidates, rootKey, commonKey)
    const repoTaskList = [...repoTasks.values()]
    const possibleTrees = inspected.filter((item) => item.ownerTaskId && item.kind !== 'pooled' && !worktreeInPool(root, item.path))
    const checkedTrees = await mapLimited(possibleTrees, async (tree) => {
      const actual = await realpath(tree.path).catch(() => '')
      if (!actual) return undefined
      const relative = path.relative(path.join(canonicalRoot, '.agentdeck-worktrees'), actual)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined
      // 在实际读取 status 前校验 Git 归属，避免每个历史工作树都调用两次 rev-parse。
      if (worktreeInPool(root, tree.path) || await worktreeOwnerTaskId(tree.path) !== tree.ownerTaskId) return undefined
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

    type Candidate = { taskId: string; branch: string; task?: Task; pending: boolean; dismissed: boolean }
    const branchSet = new Set<string>()
    for (const task of repoTaskList) {
      for (const branch of pendingSources(task)) branchSet.add(branch)
    }
    for (const branch of branches.keys()) {
      if (isIntegrationBranch(branch)) branchSet.add(branch)
    }
    const integrationCandidates: Candidate[] = []
    for (const branch of branchSet) {
      const resolved = resolveBranchCandidate(branch, repoTaskList)
      if (resolved?.task) {
        integrationCandidates.push({
          taskId: resolved.task.id,
          branch,
          task: resolved.task,
          pending: resolved.pending,
          dismissed: resolved.dismissed
        })
      } else {
        const taskId = branch.slice('agentdeck/task-'.length)
        integrationCandidates.push({
          taskId,
          branch,
          task: repoTasks.get(taskId),
          pending: false,
          dismissed: false
        })
      }
    }

    const consumedTreeKeys = new Set<string>()
    const workspaceMatches = new Map<string, Promise<boolean>>()
    const integrationItems = await mapLimited(integrationCandidates, async (candidate) => {
      const sourceSha = branches.get(candidate.branch) || ''
      const summary = await summarize(sourceSha)
      let matchingTree = visibleInspected.find((item) => item.branch === candidate.branch && !worktreeInPool(root, item.path))
      if (matchingTree && (await commonDirKey(matchingTree.path) !== commonKey
        || worktreeInPool(root, matchingTree.path)
        || await worktreeOwnerTaskId(matchingTree.path) !== matchingTree.ownerTaskId)) matchingTree = undefined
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
      let preflight: Preflight = {}
      let needsMerge = false
      let archived = false
      let archiveReason: GitIntegrationWorktreeItem['archiveReason']

      if (candidate.dismissed) {
        if (mode !== 'summary' && sourceSha && targetSha && summary.aheadCount === 0) {
          preflight = { preflight: 'merged' }
        }
        needsMerge = false
        if (!activeTask) {
          archived = true
          archiveReason = 'dismissed'
        }
      } else if (sourceSha && targetSha && summary.aheadCount === 0) {
        if (mode !== 'summary') {
          preflight = { preflight: 'merged' }
        }
        needsMerge = false
        if (!activeTask && !hasWorktreeDirty) {
          archived = true
          archiveReason = 'merged'
        }
      } else if (candidate.pending) {
        if (mode !== 'summary') {
          preflight = await inspectIntegrationHistory(root, targetSha, sourceSha)
        }
        const synced = preflight.preflight === 'equivalent' || preflight.preflight === 'identical' || preflight.preflight === 'merged'
        needsMerge = !synced && !!sourceSha && !!targetSha && !!status.branch && !isIntegrationBranch(status.branch) && summary.aheadCount > 0
        if (synced && !activeTask && !hasWorktreeDirty) {
          archived = true
          archiveReason = preflight.preflight === 'merged' ? 'merged' : 'equivalent'
        }
      } else {
        needsMerge = false
        if (summary.aheadCount > 0 && !activeTask && !hasWorktreeDirty && isIntegrationBranch(candidate.branch)) {
          let orphanEquivalent = false
          if (mode !== 'summary' && targetSha && sourceSha) {
            const baseProbe = await runGitStream(root, ['merge-base', '--all', targetSha, sourceSha], {
              timeoutMs: PREFLIGHT_TIMEOUT_MS,
              maxBytes: PREFLIGHT_MAX_BYTES
            })
            const bases = baseProbe.ok && !baseProbe.truncated ? baseProbe.stdout.trim().split(/\s+/) : []
            if (bases.length === 1 && PREFLIGHT_OID.test(bases[0]) && await checkCherryEquivalent(root, targetSha, sourceSha)) {
              preflight = {
                preflight: 'equivalent',
                mergeBaseSha: bases[0].toLowerCase(),
                preflightReason: '所有独有提交均已通过等价补丁同步到目标分支'
              }
              orphanEquivalent = true
            }
          }
          archived = true
          archiveReason = orphanEquivalent ? 'equivalent' : 'orphan'
        }
      }
      const changedFiles = treeStatus ? withWorktreeChanges(summary.changedFiles, treeStatus) : summary.changedFiles
      const note = appendNote(
        candidate.task?.integration?.note,
        !candidate.pending && !candidate.task?.integration ? '没有可用于受控合入的任务集成记录' : undefined,
        summary.note,
        targetSha && summary.aheadCount === 0 && hasWorktreeDirty ? '分支提交已合入当前分支，但托管工作树仍有未提交改动' : undefined,
        !targetSha ? '当前仓库没有可审查的目标提交' : undefined
      )
      const scope = candidate.task?.issueId || candidate.taskId
      if (scope && needsMerge && status.branch && isDirty(status) && !mergeInProgress && !status.staged.length && !status.conflictFiles.length && !workspaceMatches.has(scope)) {
        workspaceMatches.set(scope, matchesWorkspaceDelivery(root, status.branch, targetSha, scope).catch(() => false))
      }
      const item: GitIntegrationWorktreeItem = {
        kind: 'integration',
        ...(scope && await workspaceMatches.get(scope) ? { matchesDelivery: true } : {}),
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
        needsMerge,
        archived,
        ...(archived && archiveReason ? { archiveReason } : {}),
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
      const hasWorktreeDirty = isDirty(treeStatus) || treeStatus.conflictFiles.length > 0
      const changedFiles = withWorktreeChanges(summary.changedFiles, treeStatus)
      if (!activeTask && targetSha && summary.aheadCount === 0 && changedFiles.length === 0 && !treeStatus.conflictFiles.length) {
        return undefined
      }
      const dismissed = !activeTask && task?.integration?.mode === 'dismissed'
      const orphanClean = !activeTask && !task && !hasWorktreeDirty
      const archived = dismissed || orphanClean
      const archiveReason: GitIntegrationWorktreeItem['archiveReason'] = dismissed
        ? 'dismissed'
        : orphanClean
          ? 'orphan'
          : undefined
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
        worktreeDirty: hasWorktreeDirty,
        ...(task?.integration?.mode ? { mode: task.integration.mode } : {}),
        ...(note ? { note } : {}),
        ...(treeStatus.conflictFiles.length ? { conflictFiles: treeStatus.conflictFiles } : {}),
        needsMerge: false,
        archived,
        ...(archived && archiveReason ? { archiveReason } : {}),
        readOnly: true
      }
      return { item, priority: activeTask ? 1 : 2 }
    })
    const items = [...integrationItems, ...worktreeItems]
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .filter((entry) => entry.item.kind !== 'worktree' || !entry.item.worktreePath || !worktreeInPool(root, entry.item.worktreePath))
      .sort((left, right) => (
        Number(Boolean(left.item.archived)) - Number(Boolean(right.item.archived))
        || Number(!left.item.needsMerge) - Number(!right.item.needsMerge)
        || left.priority - right.priority
        || left.item.taskId.localeCompare(right.item.taskId)
        || left.item.branch.localeCompare(right.item.branch)
      ))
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

export async function dismissIntegration(
  deps: IntegrationDeps,
  repoDir: string,
  input: GitDismissIntegrationInput
): Promise<GitUiResult<GitDismissIntegrationData>> {
  if (typeof repoDir !== 'string' || !repoDir.trim() || !input || typeof input !== 'object') {
    return { ok: false, code: 'bad-request', error: '仓库目录或弃用参数不能为空' }
  }
  const taskId = typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : undefined
  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : undefined
  const worktreePath = typeof input.worktreePath === 'string' && input.worktreePath.trim() ? input.worktreePath.trim() : undefined
  if (!taskId && !branch && !worktreePath) {
    return { ok: false, code: 'bad-request', error: '至少需要提供任务 ID、分支名或工作树路径之一' }
  }
  const cleanup = input.cleanup === true
  if (branch && cleanup && !isIntegrationBranch(branch)) {
    return { ok: false, code: 'bad-request', error: '仅允许清理托管集成分支（agentdeck/task-*），严禁删除普通分支' }
  }

  const root = path.resolve(repoDir)
  const canonicalRoot = await realpath(root).catch(() => root)
  const rootKey = sharedPathKey(canonicalRoot)
  const commonKey = await commonDirKey(canonicalRoot)
  if (!commonKey) {
    return { ok: false, code: 'not-a-repo', error: '当前目录不是有效的 Git 仓库' }
  }

  const managedRootDir = path.join(canonicalRoot, '.agentdeck-worktrees')
  const resolveCanonicalOrParent = async (targetPath: string): Promise<string> => {
    return realpath(targetPath).catch(async () => {
      const resolved = path.resolve(targetPath)
      const parentResolved = await realpath(path.dirname(resolved)).catch(() => path.dirname(resolved))
      return path.join(parentResolved, path.basename(resolved))
    })
  }
  const isValidManagedWorktreeChild = async (candidatePath: string): Promise<{ valid: boolean; resolvedPath: string }> => {
    const resolved = await resolveCanonicalOrParent(candidatePath)
    const rel = path.relative(managedRootDir, resolved)
    const isDirectChild = Boolean(
      rel && rel !== '.' && rel !== '..'
      && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
      && !rel.includes(path.sep) && !rel.includes('/')
      && path.basename(resolved) !== '.metadata'
    )
    if (!isDirectChild) return { valid: false, resolvedPath: resolved }
    const exists = await stat(resolved).then((s) => s.isDirectory(), () => false)
    if (exists) {
      const wtCommon = await commonDirKey(resolved)
      if (wtCommon && wtCommon !== commonKey) return { valid: false, resolvedPath: resolved }
    }
    return { valid: true, resolvedPath: resolved }
  }

  if (worktreePath && cleanup) {
    const wtCheck = await isValidManagedWorktreeChild(worktreePath)
    if (!wtCheck.valid) {
      return { ok: false, code: 'bad-request', error: '工作树路径不在当前仓库 .agentdeck-worktrees 托管目录内，已拒绝清理' }
    }
  }

  const outputId = randomUUID()
  const started = Date.now()
  const record = (ok: boolean, message: string, finished = true) => {
    deps.output.record({
      id: outputId,
      repoDir: canonicalRoot,
      ts: started,
      cmd: `AgentDeck dismiss-integration ${JSON.stringify({ taskId, branch, worktreePath, cleanup })}`,
      durationMs: Date.now() - started,
      ok,
      code: finished ? (ok ? 0 : 1) : null,
      stdout: ok ? message : '',
      stderr: ok ? '' : message
    })
  }
  record(false, '', false)

  const allTasks = deps.store.list()
  const repoTaskMap = await filterRepoTasks(
    allTasks.filter((task) => Boolean(task.worktree?.repoDir || task.workdir)),
    rootKey,
    commonKey
  )
  const repoTasks = [...repoTaskMap.values()]

  const pathKeyCache = new Map<string, string>()
  const resolvePathKey = async (targetPath: string): Promise<string> => {
    let key = pathKeyCache.get(targetPath)
    if (!key) {
      key = sharedPathKey(await resolveCanonicalOrParent(targetPath))
      pathKeyCache.set(targetPath, key)
    }
    return key
  }

  const seedTask = taskId ? repoTaskMap.get(taskId) : undefined
  let matchBranch = branch
  if (!matchBranch && seedTask) {
    if (seedTask.integration?.branch && isIntegrationBranch(seedTask.integration.branch)) {
      matchBranch = seedTask.integration.branch
    } else if (seedTask.worktree?.branch && isIntegrationBranch(seedTask.worktree.branch)) {
      matchBranch = seedTask.worktree.branch
    }
  }
  const effectiveTargetBranch = branch || matchBranch
  let matchWtKey = worktreePath ? await resolvePathKey(worktreePath) : undefined
  if (!matchWtKey && seedTask?.worktree?.path && (!branch || seedTask.worktree.branch === branch)) {
    matchWtKey = await resolvePathKey(seedTask.worktree.path)
  }

  const matchedTasks: Task[] = []
  for (const task of repoTasks) {
    if (taskId && task.id === taskId) {
      matchedTasks.push(task)
      continue
    }
    if (branch) {
      if (taskReferencesBranch(task, branch)) {
        matchedTasks.push(task)
      }
      continue
    }
    if (matchBranch && taskReferencesBranch(task, matchBranch)) {
      matchedTasks.push(task)
      continue
    }
    if (matchWtKey && task.worktree?.path && await resolvePathKey(task.worktree.path) === matchWtKey) {
      matchedTasks.push(task)
    }
  }

  if (matchedTasks.some((task) => isActiveTask(task) || task.gitOperation !== undefined)) {
    const error = '关联任务仍在运行或执行 Git 操作，暂不可弃用或清理'
    record(false, error, true)
    return { ok: false, code: 'locked-by-task', error, outputId }
  }

  interface CandidateWorktreeCleanup {
    path: string
    expectedOwnerTaskId?: string
    expectedGenerationId?: string
    expectedBranch?: string
  }
  const candidateWorktrees = new Map<string, CandidateWorktreeCleanup>()
  const registerCandidate = async (wtPath: string, expected: Omit<CandidateWorktreeCleanup, 'path'>) => {
    const key = await resolvePathKey(wtPath)
    const prev = candidateWorktrees.get(key)
    candidateWorktrees.set(key, {
      path: prev?.path ?? wtPath,
      expectedOwnerTaskId: prev?.expectedOwnerTaskId ?? expected.expectedOwnerTaskId,
      expectedGenerationId: prev?.expectedGenerationId ?? expected.expectedGenerationId,
      expectedBranch: prev?.expectedBranch ?? expected.expectedBranch
    })
  }
  if (cleanup) {
    if (worktreePath) {
      const explicitKey = await resolvePathKey(worktreePath)
      let explicitHolder: Task | undefined
      for (const task of matchedTasks) {
        if (task.worktree?.path && (await resolvePathKey(task.worktree.path)) === explicitKey) {
          explicitHolder = task
          break
        }
      }
      await registerCandidate(worktreePath, {
        expectedOwnerTaskId: explicitHolder?.worktree?.ownerTaskId || explicitHolder?.id,
        expectedGenerationId: explicitHolder?.worktree?.generationId,
        expectedBranch: branch ?? explicitHolder?.worktree?.branch
      })
    }
    for (const task of matchedTasks) {
      if (
        task.worktree?.path
        && task.worktree.cleanupStatus !== 'removed'
        && task.worktree.cleanupStatus !== 'pooled'
        && (!effectiveTargetBranch || task.worktree.branch === effectiveTargetBranch)
      ) {
        await registerCandidate(task.worktree.path, {
          expectedOwnerTaskId: task.worktree.ownerTaskId || task.id,
          expectedGenerationId: task.worktree.generationId,
          expectedBranch: task.worktree.branch
        })
      }
    }
    if (!candidateWorktrees.size && matchBranch && isIntegrationBranch(matchBranch)) {
      const inspected = await inspectWorktrees(canonicalRoot, allTasks, { measureSize: false })
      for (const item of inspected) {
        if (item.branch === matchBranch && item.kind !== 'pooled' && !worktreeInPool(canonicalRoot, item.path)) {
          await registerCandidate(item.path, {
            expectedOwnerTaskId: item.ownerTaskId,
            expectedBranch: item.branch
          })
        }
      }
    }
    for (const cand of candidateWorktrees.values()) {
      const check = await isValidManagedWorktreeChild(cand.path)
      if (!check.valid) continue
      const diskOwner = await worktreeOwnerTaskId(check.resolvedPath)
      if (diskOwner && diskOwner !== WORKTREE_POOL_OWNER) {
        const ownerTask = deps.store.get(diskOwner)
        if (isActiveTask(ownerTask) || ownerTask?.gitOperation !== undefined) {
          const error = '关联任务仍在运行或执行 Git 操作，暂不可弃用或清理'
          record(false, error, true)
          return { ok: false, code: 'locked-by-task', error, outputId }
        }
      }
    }
  }

  const now = Date.now()
  const dismissNote = input.note?.trim() || '已标记弃用 / 已人工同步'
  const updatedTaskIds: string[] = []
  for (const task of matchedTasks) {
    const existing = task.integration
    const existingPending = (existing?.pendingBranches ?? []).filter(Boolean)
    const nextPending = branch ? existingPending.filter((item) => item !== branch) : []
    let nextIntegration: IntegrationInfo
    if (nextPending.length > 0) {
      const fallbackBranch = existing?.branch && existing.branch !== branch ? existing.branch : nextPending[0]
      nextIntegration = {
        ...existing,
        branch: fallbackBranch,
        pendingBranches: nextPending
      }
    } else {
      const { pendingBranches: _dropped, ...rest } = existing ?? {}
      // 清空最后一个待处理来源时，显式记录实际弃用的分支，避免保留 branch:'main' 误覆盖共享树上的其他分支
      const dismissedBranch = branch || rest.branch || matchBranch
      nextIntegration = {
        ...rest,
        ...(dismissedBranch ? { branch: dismissedBranch } : {}),
        mode: 'dismissed',
        dismissedAt: now,
        note: dismissNote
      }
    }
    if (deps.store.update) {
      deps.store.update(task.id, { integration: nextIntegration })
      updatedTaskIds.push(task.id)
    }
    deps.runner.pushTask?.(task.id)
  }

  const warnings: string[] = []
  let removedWorktree: boolean | undefined
  let deletedBranch: boolean | undefined
  let effectiveBranch = branch ?? matchBranch

  if (cleanup) {
    removedWorktree = false
    deletedBranch = false
    const matchedIdSet = new Set(matchedTasks.map((t) => t.id))

    for (const [wtKey, cand] of candidateWorktrees) {
      const check = await isValidManagedWorktreeChild(cand.path)
      if (!check.valid) {
        warnings.push(`跳过非托管工作树路径：${cand.path}`)
        continue
      }
      const wtResolved = check.resolvedPath
      if (worktreeInPool(canonicalRoot, wtResolved)) {
        warnings.push(`工作树已进入复用池，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      const diskMetas = listWorktreeMetadata(canonicalRoot)
      const diskMeta = diskMetas.find((m) => sharedPathKey(path.resolve(m.path)) === wtKey)
      const diskOwner = diskMeta?.ownerTaskId || (await worktreeOwnerTaskId(wtResolved))
      if (diskOwner === WORKTREE_POOL_OWNER) {
        warnings.push(`工作树已进入复用池，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      if (cand.expectedOwnerTaskId && diskOwner && diskOwner !== cand.expectedOwnerTaskId) {
        warnings.push(`工作树归属已变化，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      if (!cand.expectedOwnerTaskId && diskOwner) {
        const diskOwnerTask = deps.store.get(diskOwner)
        if (diskOwnerTask && !matchedIdSet.has(diskOwnerTask.id)) {
          warnings.push(`工作树正归属其他任务，跳过清理：${path.basename(wtResolved)}`)
          continue
        }
      }
      const expectedBranch = cand.expectedBranch ?? effectiveTargetBranch
      if (expectedBranch && diskMeta?.branch && diskMeta.branch !== expectedBranch) {
        warnings.push(`工作树检出分支 ${diskMeta.branch} 与待清理分支 ${expectedBranch} 不符，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      const expectedOwnerTaskId = cand.expectedOwnerTaskId ?? diskMeta?.ownerTaskId
      const expectedGenerationId = cand.expectedGenerationId ?? diskMeta?.generationId
      const branchForHolderCheck = expectedBranch ?? diskMeta?.branch
      const wtTargetKeys = new Set<string>([wtKey, worktreePathKey(wtResolved), worktreePathKey(cand.path)])
      try { wtTargetKeys.add(sharedPathKey(realpathSync(wtResolved))) } catch {}
      try { wtTargetKeys.add(worktreePathKey(realpathSync(wtResolved))) } catch {}
      const matchesTargetDirSync = (candidate?: string): boolean => {
        if (!candidate) return false
        if (wtTargetKeys.has(sharedPathKey(path.resolve(candidate))) || wtTargetKeys.has(worktreePathKey(candidate))) return true
        try {
          const rp = realpathSync(candidate)
          return wtTargetKeys.has(sharedPathKey(rp)) || wtTargetKeys.has(worktreePathKey(rp))
        } catch {
          return false
        }
      }
      const collectDirHoldersSync = (candidates: readonly Task[]): Task[] => {
        // Rebuild for each check to preserve TOCTOU protection, but resolve
        // shared historical paths only once within that check.
        const matches = new Map<string, boolean>()
        const matchesOnce = (dir?: string): boolean => {
          if (!dir) return false
          if (!matches.has(dir)) matches.set(dir, matchesTargetDirSync(dir))
          return matches.get(dir)!
        }
        return candidates.filter(liveTask => Boolean(
          (diskOwner && liveTask.id === diskOwner)
          || matchesOnce(liveTask.worktree?.path)
          || matchesOnce(liveTask.workdir)
        ))
      }
      const hasBlockingHolderSync = (ownGitOpToken?: string): boolean => {
        // Filter by state before filesystem lookup, retaining finished tasks
        // that still hold a Git operation.
        const potentiallyBlocking = deps.store.list().filter(liveTask =>
          isActiveTask(liveTask)
          || (liveTask.gitOperation !== undefined && liveTask.gitOperation.token !== ownGitOpToken)
          || Boolean(branchForHolderCheck && pendingSources(liveTask).includes(branchForHolderCheck))
          || Boolean(!matchedIdSet.has(liveTask.id) && liveTask.worktree?.ownerTaskId && liveTask.worktree.ownerTaskId === diskOwner
            && liveTask.integration?.mode !== 'dismissed' && liveTask.integration?.mode !== 'merged_to_base'
            && (!branchForHolderCheck || liveTask.worktree.branch !== branchForHolderCheck))
        )
        return collectDirHoldersSync(potentiallyBlocking).length > 0
      }
      // 先占住跨模块共享的目录删除互斥锁：此后任意已有/新增持有者的 claimRun 与目录继承绑定均被原子拒绝
      const releaseDeleteLock = acquireWorktreeDeleteLock(wtResolved, cand.path)
      let reclaimed: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
      try {
        if (hasBlockingHolderSync()) {
          warnings.push(`工作树仍有未处置或活跃持有者，跳过清理：${path.basename(wtResolved)}`)
          continue
        }
        // 与任务运行权（TaskStore.claimRun）双重互斥：占住已知持有者的持久 gitOperation 锁后再异步释放会话并回收目录
        const holderTargets = collectDirHoldersSync(deps.store.list())
        let wtGitOp: ReturnType<NonNullable<TaskStore['claimGitOperation']>> | undefined
        if (holderTargets.length > 0 && deps.store.claimGitOperation && deps.store.releaseGitOperation) {
          wtGitOp = deps.store.claimGitOperation(holderTargets.map((t) => ({
            id: t.id,
            expected: {
              status: t.status,
              runId: t.runId,
              executionOwner: t.executionOwner,
              workdir: t.workdir,
              workVersion: t.workVersion
            }
          })))
          if (!wtGitOp) {
            warnings.push(`工作树关联任务状态已变化或进入运行，跳过清理：${path.basename(wtResolved)}`)
            continue
          }
        }
        try {
          reclaimed = await reclaimWorktree(wtResolved, {
            force: true,
            deleteBranch: false,
            ...(expectedOwnerTaskId ? { expectedOwnerTaskId } : {}),
            ...(expectedGenerationId ? { expectedGenerationId } : {}),
            ...(expectedBranch ? { expectedBranch } : {}),
            beforeReclaim: async (w) => {
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              if (deps.runner.releaseWorktreeSessions) {
                const released = await deps.runner.releaseWorktreeSessions(w)
                if (!released) return false
              }
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              return true
            },
            beforeRemoveAttempt: async () => hasBlockingHolderSync(wtGitOp?.token) ? 'worktree has active or pending holder' : null
          })
        } finally {
          if (wtGitOp) deps.store.releaseGitOperation?.(wtGitOp)
        }
      } finally {
        releaseDeleteLock()
      }
      if (!reclaimed) continue
      if (reclaimed.ok) {
        removedWorktree = true
        if (!effectiveBranch && reclaimed.branch && isIntegrationBranch(reclaimed.branch)) {
          effectiveBranch = reclaimed.branch
        }
        for (const task of matchedTasks) {
          if (task.worktree?.path && await resolvePathKey(task.worktree.path) === wtKey) {
            if (deps.store.update) {
              deps.store.update(task.id, {
                worktree: {
                  ...task.worktree,
                  cleanupStatus: 'removed',
                  cleanedAt: Date.now(),
                  cleanupReason: 'dismissed'
                }
              })
            }
            deps.runner.pushTask?.(task.id)
          }
        }
      } else {
        warnings.push(`清理工作树失败（${path.basename(wtResolved)}）：${reclaimed.reason || reclaimed.status}`)
      }
    }

    if (effectiveBranch && isIntegrationBranch(effectiveBranch)) {
      const headRef = await runGitStream(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { maxBytes: 1024 })
      const currentBranch = headRef.ok && !headRef.truncated ? headRef.stdout.trim() : ''
      if (currentBranch === effectiveBranch) {
        warnings.push(`主仓库当前正检出集成分支 ${effectiveBranch}，已跳过删除分支`)
      } else {
        const exists = await runGitStream(canonicalRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${effectiveBranch}`], { maxBytes: 1024 })
        if (exists.ok) {
          const deleted = await deleteBranch(canonicalRoot, effectiveBranch)
          if (deleted) {
            deletedBranch = true
          } else {
            warnings.push(`删除集成分支 ${effectiveBranch} 失败`)
          }
        }
      }
    }
  }

  if (matchedTasks.length === 0) {
    if (!cleanup || (!removedWorktree && !deletedBranch)) {
      const error = warnings.length ? warnings.join('；') : '未找到匹配的集成任务、集成分支或托管工作树'
      record(false, error, true)
      return { ok: false, code: warnings.length ? 'git-failed' : 'not-found', error, outputId }
    }
  }

  const parts: string[] = []
  if (updatedTaskIds.length) parts.push(`已将 ${updatedTaskIds.length} 个关联任务标记为弃用 / 已人工同步`)
  if (removedWorktree) parts.push('已清理托管工作树')
  if (deletedBranch && effectiveBranch) parts.push(`已删除集成分支 ${effectiveBranch}`)
  if (warnings.length) parts.push(`警告：${warnings.join('；')}`)
  const message = parts.join('；') || '已完成弃用处理'
  record(true, message, true)
  return {
    ok: true,
    data: {
      ...(taskId ? { taskId } : matchedTasks[0] ? { taskId: matchedTasks[0].id } : {}),
      ...(effectiveBranch ? { branch: effectiveBranch } : {}),
      updatedTaskIds,
      ...(cleanup ? { removedWorktree, deletedBranch } : {}),
      ...(warnings.length ? { warnings } : {}),
      message
    },
    outputId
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
