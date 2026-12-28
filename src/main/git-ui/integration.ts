import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { promisify } from 'node:util'
import path from 'node:path'
import {
  parsePorcelainV2Z,
  sanitizeGitOutput,
  type GitApplyDeliveryInput,
  type GitDeliveryReport,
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
  isBranchCheckedOut,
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
import { deliverySnapshot, deliveryStatus, inspectDelivery, type InspectDeliveryInput } from './delivery'
import { MANUAL_DELIVERY_REASON } from '../delivery-handoff'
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
  store: Pick<TaskStore, 'list' | 'get'> & Partial<Pick<TaskStore, 'update' | 'claimGitOperation' | 'releaseGitOperation' | 'transaction'>>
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

async function gitRead(repoDir: string, cwd: string, args: string[], pending?: ReturnType<typeof readPorcelain>): Promise<string> {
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

function ignoredUntracked(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return normalized.endsWith('.pyc') || normalized.split('/').some((segment) => IGNORED_UNTRACKED_SEGMENTS.has(segment))
}

function isDirty(status: ParsedPorcelainV2): boolean {
  return status.staged.length > 0 || status.unstaged.length > 0
    || status.untracked.some((entry) => !ignoredUntracked(entry.path))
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

/** 找出实际完成改动的子任务和发起它的顶层任务，让同一任务的多份交付能区分开 */
function deliveryOrigin(tasks: ReadonlyMap<string, Task>, source: Pick<Source, 'branch' | 'taskId' | 'owner' | 'related'>): Pick<GitIntegrationWorktreeItem, 'worker' | 'rootTask'> {
  const workers = source.related.filter(task => task.parentTaskId && (task.id === source.owner || (source.branch && task.worktree?.branch === source.branch)))
    .sort((a, b) => Number(b.status === 'done') - Number(a.status === 'done') || taskRecency(b) - taskRecency(a))
  const worker = workers[0]
  // 子单分支名是「顶层任务 ID + _c序号」，任务记录已删时仍能认出来源
  let root = tasks.get(worker?.id ?? source.taskId) ?? tasks.get(source.taskId.replace(/_c\d+$/, ''))
  for (let depth = 0; root?.parentTaskId && depth < 8; depth++) {
    const parent = tasks.get(root.parentTaskId)
    if (!parent) break
    root = parent
  }
  return {
    ...(worker ? { worker: { taskId: worker.id, title: worker.title, status: worker.status, ...(worker.endedAt ? { endedAt: worker.endedAt } : {}) } } : {}),
    ...(root && root.id !== source.taskId ? { rootTask: { taskId: root.id, title: root.title } } : {})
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

const managedBranch = (name?: string): name is string => !!name && /^agentdeck\/.+/.test(name)
const busy = (task: Task) => isActiveTask(task) || task.gitOperation !== undefined
type SummaryProbe = ReturnType<typeof readPorcelain>

interface Source {
  branch: string
  sourceSha: string
  worktreePath?: string
  owner?: string
  taskId: string
  task?: Task
  related: Task[]
  dismissed: boolean
  pending: boolean
}

function holdsSource(task: Task, source: Pick<Source, 'owner' | 'branch' | 'worktreePath'>) {
  return task.id === source.owner || taskReferencesBranch(task, source.branch)
    || !!(source.worktreePath && [task.worktree?.path, task.workdir].some(dir => dir && worktreePathKey(dir) === worktreePathKey(source.worktreePath!)))
}

/** 只为现存引用和实际登记的工作树找任务。历史记录本身从不触发逐任务 Git 查询。 */
async function sources(root: string, tasks: readonly Task[]) {
  const [refs, registrations, common] = await Promise.all([
    gitRead(root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/agentdeck/']),
    gitRead(root, root, ['worktree', 'list', '--porcelain', '-z']),
    gitRead(root, root, ['rev-parse', '--git-common-dir'])
  ])
  const branches = parseBranches(refs)
  const commonKey = sharedPathKey(await realpath(path.resolve(root, common.trim())))
  const canonicalRoot = await realpath(root)
  const managed = path.join(canonicalRoot, '.agentdeck-worktrees')
  const metadata = new Map(listWorktreeMetadata(root)
    .filter(m => worktreePathKey(m.repoDir) === worktreePathKey(canonicalRoot))
    .map(m => [worktreePathKey(m.path), m]))
  const trees: Pick<Source, 'branch' | 'sourceSha' | 'worktreePath' | 'owner'>[] = []
  for (const record of registrations.split('\0\0')) {
    const lines = record.split('\0')
    const dir = lines[0].slice('worktree '.length)
    if (!dir || worktreePathKey(path.dirname(dir)) !== worktreePathKey(managed)) continue
    const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? ''
    const sourceSha = lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? ''
    const owner = metadata.get(worktreePathKey(dir))?.ownerTaskId
    if (owner === WORKTREE_POOL_OWNER || worktreeInPool(root, dir)) {
      branches.delete(branch)
      continue
    }
    if (!owner) continue
    const actual = await realpath(dir).catch(() => '')
    if (!actual || worktreePathKey(actual) !== worktreePathKey(dir)) continue
    trees.push({ branch, sourceSha, worktreePath: actual, owner })
    branches.delete(branch)
  }
  for (const [branch, sourceSha] of branches) trees.push({ branch, sourceSha })
  const relevant = tasks.filter(task => trees.some(tree => holdsSource(task, tree)))
  const repoTasks = [...(await filterRepoTasks(relevant, sharedPathKey(canonicalRoot), commonKey)).values()]
  const items: Source[] = trees.map(tree => {
    const related = repoTasks.filter(task => holdsSource(task, tree))
    const resolved = resolveBranchCandidate(tree.branch, related)
    const task = pickPreferredTask(related.filter(isActiveTask)) ?? resolved?.task ?? pickPreferredTask(related)
    const taskId = task?.id ?? tree.owner ?? tree.branch.replace(/^agentdeck\/(?:task-)?/, '')
    return { ...tree, taskId, task, related, pending: !!resolved?.pending,
      dismissed: resolved?.dismissed ?? task?.integration?.mode === 'dismissed' }
  })
  return { items, commonKey }
}

interface History { aheadCount: number; mergeBaseSha: string; baseSha: string }
const historyCache = new Map<string, History>()

async function sourceHistory(root: string, source: Source, target: string, refresh = false): Promise<History> {
  const sha = source.sourceSha
  if (!OID_PATTERN.test(sha) || !OID_PATTERN.test(target)) throw new Error('缺少来源或目标提交')
  const integration = isIntegrationBranch(source.branch)
  const records = integration ? [] : source.related
    .filter(t => t.worktree && (source.branch ? t.worktree.branch === source.branch : holdsSource(t, source)))
    .sort((a, b) => a.createdAt - b.createdAt || (a.phaseIndex ?? 0) - (b.phaseIndex ?? 0))
  const candidates = [...new Set(records.map(t => t.worktree!.replay?.commitSha || t.worktree!.baseSha))]
  const key = JSON.stringify([root, sha, target, integration, candidates])
  const cached = historyCache.get(key)
  if (cached && !refresh) return cached
  const [common, count] = await Promise.all([
    gitRead(root, root, ['--no-replace-objects', 'merge-base', '--all', target, sha]),
    gitRead(root, root, ['--no-replace-objects', 'rev-list', '--count', `${target}..${sha}`])
  ])
  if (!OID_PATTERN.test(common.trim()) || !/^\d+$/.test(count.trim())) throw new Error('无法确定唯一的共同祖先')
  const mergeBaseSha = common.trim()
  let baseSha = mergeBaseSha
  if (records.length) {
    baseSha = ''
    for (const candidate of candidates) {
      if (!OID_PATTERN.test(candidate)) continue
      const probe = await runGitStream(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', candidate, sha], { timeoutMs: 15000 })
      if (probe.truncated || probe.timedOut || (!probe.ok && probe.code !== 1)) throw new Error('无法核实任务基线')
      if (probe.ok) { baseSha = candidate; break }
    }
    if (!baseSha) throw new Error('没有仍为交付祖先的任务基线')
  } else if (!integration && mergeBaseSha !== sha) {
    const log = await gitRead(root, root, ['--no-replace-objects', 'log', '--reverse', '--topo-order', '--format=%H %s', `${mergeBaseSha}..${sha}`])
    const first = log.split('\n').find(line => /^[a-f0-9]+ agentdeck: (?:baseline$|领队未提交基线回放)/.test(line))
    if (first) baseSha = first.split(' ')[0]
  }
  const history = { aheadCount: Number(count), mergeBaseSha, baseSha }
  historyCache.set(key, history)
  if (historyCache.size > 512) historyCache.delete(historyCache.keys().next().value!)
  return history
}

async function verifyTree(source: Source, root: string, commonKey: string) {
  const dir = source.worktreePath
  if (!dir) return
  if (await commonDirKey(dir) !== commonKey || worktreeInPool(root, dir) || await worktreeOwnerTaskId(dir) !== source.owner) {
    throw new Error('托管工作树归属已变化')
  }
  const status = await deliveryStatus(dir)
  if (status.headSha !== source.sourceSha || status.branch !== source.branch) throw new Error('工作树检出状态已变化')
  return status
}

export async function deliverySourceForApply(deps: IntegrationDeps, root: string, input: GitApplyDeliveryInput):
  Promise<GitUiResult<{ inspection: InspectDeliveryInput; locked: (token?: string) => boolean; relatedTaskIds: string[]; deliveryTaskIds: string[] }>> {
  const { items, commonKey } = await sources(root, deps.store.list())
  const matches = items.filter(s => (s.taskId === input.taskId || s.related.some(t => t.id === input.taskId))
    && (input.branch === undefined || s.branch === input.branch)
    && (!input.worktreePath || (s.worktreePath && worktreePathKey(s.worktreePath) === worktreePathKey(input.worktreePath))))
  if (matches.length !== 1) return { ok: false, code: 'stale-ref', error: '交付来源已变化，请刷新后重试' }
  const source = matches[0]
  const locked = (token?: string) => {
    const tasks = deps.store.list()
    const requested = tasks.find(t => t.id === input.taskId)
    if (requested?.deliveryTransferToTaskId) return true
    if (source.related.some(r => {
      const current = tasks.find(t => t.id === r.id)
      const handoff = current?.deliveryHandoff
      const manual = handoff?.state === 'quarantined' && handoff.reason === MANUAL_DELIVERY_REASON
      const owner = handoff && tasks.find(t => t.id === handoff.ownerTaskId)
      return !!handoff && ((!manual && handoff.state !== 'approved') || handoff.childRunId !== current?.runId
        || handoff.ownerTaskId !== r.deliveryHandoff?.ownerTaskId || !owner
        || busy(owner) && !(token && owner.gitOperation?.token === token && !isActiveTask(owner)))
    })) return true
    return tasks.some(t => busy(t) && !(token && t.gitOperation?.token === token && !isActiveTask(t)) && (t.id === input.taskId || source.related.some(r => r.id === t.id)
      || (!!source.worktreePath && t.worktree?.path && worktreePathKey(t.worktree.path) === worktreePathKey(source.worktreePath))
      || (t.worktree?.repoDir && worktreePathKey(t.worktree.repoDir) === worktreePathKey(root) && taskReferencesBranch(t, source.branch))))
  }
  if (locked()) return { ok: false, code: 'locked-by-task', error: '来源任务正在运行或执行 Git 操作' }
  const targetSha = (await gitRead(root, root, ['rev-parse', '--verify', 'HEAD'])).trim()
  await verifyTree(source, root, commonKey)
  const history = await sourceHistory(root, source, targetSha, true).catch(() => undefined)
  if (!history) return { ok: false, code: 'stale-ref', error: '来源基线无法核实，请刷新后重试' }
  const { baseSha } = history
  const relatedTaskIds = [...new Set([input.taskId, ...source.related.map(t => t.id),
    ...source.related.flatMap(t => t.deliveryHandoff ? [t.deliveryHandoff.ownerTaskId] : [])])]
  const deliveryTaskIds = source.related.filter(t => t.deliveryHandoff).map(t => t.id)
  return { ok: true, data: { locked, relatedTaskIds, deliveryTaskIds, inspection: {
    root, targetSha, baseSha, sourceSha: source.sourceSha, worktreePath: source.worktreePath
  } } }
}

async function listDeliveries(root: string, tasks: readonly Task[], targetSha: string, summary: boolean) {
  const { items, commonKey } = await sources(root, tasks)
  // 已合入的分支可以一次证明 source 就是 merge-base。无单独基线、无工作树时也就没有交付差异。
  const mergedTips = new Set<string>()
  if (items.length && OID_PATTERN.test(targetSha)) {
    const merged = await gitRead(root, root, ['--no-replace-objects', 'for-each-ref', `--merged=${targetSha}`,
      '--format=%(objectname)', 'refs/heads/agentdeck/'])
    for (const line of merged.trim().split(/\r?\n/)) if (OID_PATTERN.test(line)) mergedTips.add(line)
  }
  return mapLimited(items, async source => {
    let status: ParsedPorcelainV2 | undefined
    let history: History | undefined
    let delivery: GitDeliveryReport
    try {
      if (source.related.some(isActiveTask)) throw new Error('任务仍在运行，暂不核对')
      status = await verifyTree(source, root, commonKey)
      const { sourceSha, worktreePath, branch } = source
      const useCommonBase = isIntegrationBranch(branch) || !source.related.some(t => t.worktree?.branch === branch)
      if (!worktreePath && useCommonBase && mergedTips.has(sourceSha)) {
        history = { aheadCount: 0, baseSha: sourceSha, mergeBaseSha: sourceSha }
        delivery = { verdict: 'empty', baseSha: sourceSha, snapshotSha: sourceSha, includesUncommitted: false, files: [] }
      } else {
        history = await sourceHistory(root, source, targetSha)
        delivery = await inspectDelivery({ root, targetSha, summary, baseSha: history.baseSha, sourceSha, worktreePath }, status)
      }
      if (source.worktreePath && (worktreeInPool(root, source.worktreePath) || await worktreeOwnerTaskId(source.worktreePath) !== source.owner)) {
        throw new Error('工作树归属已变化，请刷新后重试')
      }
    } catch (error) {
      delivery = { baseSha: history?.baseSha ?? '', snapshotSha: source.sourceSha, includesUncommitted: false,
        files: [], verdict: 'unknown', reason: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
    }
    const merged = history?.aheadCount === 0 && !delivery.includesUncommitted
    const proven = delivery.verdict === 'landed' || delivery.verdict === 'empty'
    const archiveReason = source.dismissed ? 'dismissed' : proven ? merged ? 'merged' : 'equivalent' : undefined
    const needsMerge = !source.dismissed && (delivery.verdict === 'partial' || delivery.verdict === 'pending')
    return { source, status, history, delivery, archiveReason, needsMerge } as const
  })
}

export async function countPendingIntegrations(root: string, _common: string, tasks: readonly Task[]): Promise<number | undefined> {
  try {
    const target = await runGitStream(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { maxBytes: 1024 })
    if (target.truncated || (!target.ok && target.code !== 1)) return undefined
    if (!target.ok) return 0
    return (await listDeliveries(root, tasks, target.stdout.trim(), true)).filter(row => row.needsMerge).length
  } catch { return undefined }
}

export async function getIntegrations(deps: IntegrationDeps, repoDir: string, mode?: 'summary', summary?: SummaryProbe | (() => SummaryProbe)): Promise<GitUiResult<GitIntegrationsData>> {
  if (summary && typeof summary !== 'function') void summary.catch(() => undefined)
  if (typeof repoDir !== 'string' || !repoDir.trim()) return { ok: false, code: 'bad-request', error: '仓库目录不能为空' }
  try {
    const tasks = deps.store.list()
    const root = path.resolve(repoDir)
    const brief = mode === 'summary'
    const pending = brief ? (typeof summary === 'function' ? summary() : summary) : undefined
    const [statusText, merging] = await Promise.all([
      gitRead(root, root, ['status', '--porcelain=v2', '--branch', '-z', brief ? '--untracked-files=normal' : '--untracked-files=all'], pending),
      hasMergeHead(deps, root)
    ])
    const main = parsePorcelainV2Z(statusText, Number.MAX_SAFE_INTEGER)
    if (!main.branch && !main.detached) throw new ReadError('无法读取当前分支状态', 'git-failed')
    const targetSha = main.headSha.toLowerCase()
    const rows = await listDeliveries(root, tasks, targetSha, brief)
    const matches = new Map<string, Promise<boolean>>()
    const tasksById = new Map(tasks.map(task => [task.id, task]))
    const items = await mapLimited(rows, async ({ source, status, history, delivery, archiveReason, needsMerge }): Promise<GitIntegrationWorktreeItem> => {
      const { task, taskId, branch, sourceSha, worktreePath } = source
      const scope = task?.issueId || taskId
      if (needsMerge && source.pending && main.branch && isDirty(main) && !merging && !main.staged.length && !main.conflictFiles.length && !matches.has(scope)) {
        matches.set(scope, matchesWorkspaceDelivery(root, main.branch, targetSha, scope).catch(() => false))
      }
      const conflicts = delivery.files.filter(f => f.merge === 'conflict').map(f => f.path)
      const preflight: Preflight = brief || archiveReason === 'dismissed' ? {} : {
        mergeBaseSha: history?.mergeBaseSha,
        preflight: archiveReason ?? (delivery.verdict === 'unknown' || delivery.files.some(f => f.merge === 'unknown')
          ? 'unknown' : conflicts.length ? 'conflict' : 'clean'),
        ...(conflicts.length ? { preflightConflicts: conflicts } : {}),
        ...(delivery.reason ? { preflightReason: delivery.reason } : {})
      }
      return {
        kind: !worktreePath || isIntegrationBranch(branch) ? 'integration' : 'worktree',
        ...taskDetails(deps, task, taskId), ...deliveryOrigin(tasksById, source), branch, sourceSha, targetSha, targetBranch: main.branch,
        aheadCount: history?.aheadCount ?? 0, delivery, ...preflight,
        changedFiles: delivery.files.map(({ path, status }) => ({ path, status })),
        ...(worktreePath ? { worktreePath, worktreeDirty: !!status && (isDirty(status) || !!status.conflictFiles.length) } : {}),
        ...(status?.conflictFiles.length ? { conflictFiles: status.conflictFiles } : {}),
        ...(task?.integration?.mode ? { mode: task.integration.mode } : {}),
        ...(task?.integration?.note ? { note: task.integration.note } : {}),
        ...(await matches.get(scope) ? { matchesDelivery: true } : {}),
        needsMerge, archived: !!archiveReason, ...(archiveReason ? { archiveReason } : {}), readOnly: true
      }
    })
    items.sort((a, b) => Number(a.archived) - Number(b.archived) || Number(b.needsMerge) - Number(a.needsMerge)
      || a.taskId.localeCompare(b.taskId) || a.branch.localeCompare(b.branch))
    return { ok: true, data: {
      repoDir: root, currentBranch: main.branch, currentHeadSha: targetSha, mainDirty: merging || isDirty(main),
      ...(brief ? { summaryOnly: true } : {}), items: items.filter(item => !item.worktreePath || !worktreeInPool(root, item.worktreePath))
    } }
  } catch (error) {
    if (error instanceof ReadError) return { ok: false, code: error.code, error: error.message, outputId: error.outputId }
    return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}

/** 按内容核对本仓库的待合入记录：分支已删除、内容已落地或已弃用的来源销账。
 *  返回疑似已合入的来源，它们等用户确认，不参与自动重试。 */
export async function reconcileIntegrationRecords(
  deps: { store: Pick<TaskStore, 'list' | 'get' | 'updateIf'>; pushTask?: (taskId: string) => void },
  root: string,
  taskIds: readonly string[]
): Promise<Set<string>> {
  const [refs, head, target] = await Promise.all([
    gitRead(root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/agentdeck/']),
    gitRead(root, root, ['rev-parse', '--verify', 'HEAD']),
    runGitStream(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { maxBytes: 4096 })
  ])
  const existing = parseBranches(refs)
  const current = target.ok ? target.stdout.trim() : ''
  const rows = new Map((await listDeliveries(root, deps.store.list(), head.trim(), true)).map(row => [row.source.branch, row]))
  const uncertain = new Set([...rows].filter(([, row]) => row.delivery.verdict === 'likely-landed').map(([branch]) => branch))
  for (const id of taskIds) {
    const task = deps.store.get(id)
    const record = task?.integration
    if (!task || !record || busy(task)) continue
    const settled = (branch: string) => {
      if (!existing.has(branch)) return true
      const row = rows.get(branch)
      if (!row) return false
      return row.source.dismissed || (!!current && current === record.targetBranch
        && (row.delivery.verdict === 'landed' || row.delivery.verdict === 'empty'))
    }
    const pending = record.pendingBranches ?? []
    const held = record.heldBranches ?? []
    const nextPending = pending.filter(branch => !settled(branch))
    const nextHeld = held.filter(item => !settled(item.branch))
    if (nextPending.length === pending.length && nextHeld.length === held.length) continue
    const { pendingBranches: _pending, heldBranches: _held, retryHeads, ...rest } = record
    const heads = Object.entries(retryHeads ?? {}).filter(([branch]) => nextPending.includes(branch))
    const next: IntegrationInfo = {
      ...rest,
      ...(nextPending.length ? {
        branch: rest.branch && nextPending.includes(rest.branch) ? rest.branch : nextPending[0],
        pendingBranches: nextPending
      } : pending.length && rest.mode !== 'dismissed' ? {
        branch: rest.targetBranch ?? current,
        mode: 'merged_to_base' as const,
        note: '待合入来源已核对，内容已在目标分支或分支已清理'
      } : {}),
      ...(nextHeld.length ? { heldBranches: nextHeld } : {}),
      ...(heads.length ? { retryHeads: Object.fromEntries(heads) } : {})
    }
    if (deps.store.updateIf(id, { status: task.status, runId: task.runId, workVersion: task.workVersion }, { integration: next })) deps.pushTask?.(id)
  }
  return uncertain
}

/** 与分支列表/历史图使用的 heads、remotes、tags 隔离。创建和裁剪共用一次引用事务。 */
async function saveTrash(root: string, sha: string) {
  if (!OID_PATTERN.test(sha)) throw new Error('无法确认要保存的提交')
  const prefix = 'refs/agentdeck/trash/'
  const refs = await gitRead(root, root, ['for-each-ref', '--sort=-refname', '--format=%(refname) %(objectname)', prefix])
  const lines = refs.split(/\r?\n/).filter(Boolean)
  const commands = [`create ${prefix}${Date.now()}-${randomUUID()} ${sha}`]
  for (const line of lines.slice(49)) {
    const [ref, old] = line.split(' ')
    if (!ref.startsWith(prefix) || !OID_PATTERN.test(old)) throw new Error('无法核实恢复记录')
    commands.push(`delete ${ref} ${old}`)
  }
  const saved = await runGitStream(root, ['update-ref', '--no-deref', '--stdin'], {
    input: commands.join('\n') + '\n', readOnly: false, timeoutMs: 15000
  })
  if (!saved.ok || saved.truncated) throw new Error('保存恢复快照失败')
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
  if (branch && cleanup && !managedBranch(branch)) {
    return { ok: false, code: 'bad-request', error: '仅允许清理托管分支（agentdeck/*），严禁删除普通分支' }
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
    if (seedTask.integration?.branch && managedBranch(seedTask.integration.branch)) {
      matchBranch = seedTask.integration.branch
    } else if (seedTask.worktree?.branch && managedBranch(seedTask.worktree.branch)) {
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
    if (!candidateWorktrees.size && matchBranch && managedBranch(matchBranch)) {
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
    const existing = task.integration && { ...task.integration }
    if (existing?.heldBranches) {
      const held = branch ? existing.heldBranches.filter(item => item.branch !== branch) : []
      if (held.length) existing.heldBranches = held
      else delete existing.heldBranches
    }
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
  const saved = new Set<string>()
  let savedTip: string | undefined
  let detachedTree = false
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
            ...(!branch ? { allowDetached: true } : {}),
            beforeReclaim: async (w) => {
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              if (deps.runner.releaseWorktreeSessions) {
                const released = await deps.runner.releaseWorktreeSessions(w)
                if (!released) return false
              }
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              return true
            },
            beforeRemoveAttempt: async () => {
              if (hasBlockingHolderSync(wtGitOp?.token)) return 'worktree has active or pending holder'
              try {
                const status = await deliveryStatus(wtResolved)
                const detached = !branch && status.detached
                if ((!detached && status.branch !== expectedBranch) || await commonDirKey(wtResolved) !== commonKey) return '工作树检出状态已变化'
                const sha = await deliverySnapshot(status.headSha, wtResolved, status)
                if (!saved.has(sha)) await saveTrash(canonicalRoot, sha)
                saved.add(sha)
                if (detached) detachedTree = true
                else savedTip = status.headSha
              } catch (error) {
                return `无法保存恢复快照，已保留工作树：${sanitizeGitOutput(String(error))}`
              }
              return hasBlockingHolderSync(wtGitOp?.token) ? 'worktree has active or pending holder' : null
            }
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
        if (!effectiveBranch && reclaimed.branch && managedBranch(reclaimed.branch)) {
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

    if (effectiveBranch && managedBranch(effectiveBranch) && !warnings.length && !detachedTree) {
      const ref = `refs/heads/${effectiveBranch}`
      const tip = await runGitStream(canonicalRoot, ['show-ref', '--verify', '--hash', ref], { maxBytes: 1024 })
      if (tip.ok && !tip.truncated && OID_PATTERN.test(tip.stdout.trim())) {
        const sha = tip.stdout.trim()
        try {
          if (savedTip && savedTip !== sha) throw new Error('分支已变化')
          if (!savedTip) {
            await saveTrash(canonicalRoot, sha)
            saved.add(sha)
          }
          const checked = await isBranchCheckedOut(canonicalRoot, effectiveBranch)
          const symbolic = await runGitStream(canonicalRoot, ['symbolic-ref', '--quiet', ref])
          if (!checked.ok || checked.checkedOut || symbolic.code !== 1 || symbolic.timedOut || symbolic.truncated) throw new Error('分支已检出或无法核实分支状态')
          if (deps.store.list().some(t => busy(t) && matchedIdSet.has(t.id))) throw new Error('关联任务已开始运行')
          // 以已保存的分支头为条件删除，拒绝丢弃并发更新。
          const deleted = await runGitStream(canonicalRoot, ['update-ref', '--no-deref', '-d', ref, sha], { readOnly: false, lockRetryDelaysMs: [] })
          if (!deleted.ok || deleted.truncated) throw new Error('分支已变化或无法删除')
          deletedBranch = true
        } catch (error) {
          warnings.push(`已保留分支 ${effectiveBranch}：${sanitizeGitOutput(String(error))}`)
        }
      } else if (tip.truncated || tip.timedOut || !/not a valid ref/i.test(tip.stderr)) {
        warnings.push(`无法核实分支 ${effectiveBranch}，跳过删除`)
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
  if (updatedTaskIds.length) parts.push(`已将 ${updatedTaskIds.length} 个关联任务标记为已处理`)
  if (removedWorktree) parts.push('已清理托管工作树')
  if (deletedBranch && effectiveBranch) parts.push(`已删除分支 ${effectiveBranch}`)
  if (saved.size) parts.push(`可恢复提交 ${[...saved].map(sha => sha.slice(0, 12)).join('、')}`)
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
