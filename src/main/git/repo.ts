// 仓库与分支探测：是否 git 仓库、当前分支、分支占用、仓库主根与 worktree 可用性。
import fs from 'node:fs'
import path from 'node:path'
import type { IntegrationInfo } from '../../shared/types'
import { runGit, repoProbeEnv, gitError, readOnlyGitEnv, git, runGitWithLockRetry } from './exec'
import type { GitCommandResult } from './exec'
import { worktreePathKey, resolveWorktreeGitDirSync } from './paths'

/** 集成分支（agentdeck/task-<taskId>）持有用户尚未 merge 的唯一集成结果：
 *  启动清扫一律不得删除，只有删任务的显式回收路径（tasks:delete → removeWorktree）可以带走它。 */
export function isIntegrationBranch(name: string | undefined | null): boolean {
  return !!name && /^agentdeck\/task-[^/]+$/.test(name)
}

/** 识别历史版本 delegate.ts 无改动兜底在集成树上误标的记录：
 *  合法的直合落盘只会指向主/业务分支（如 main），绝不会出现 `mode === 'merged_to_base'` 且 `branch` 为 `agentdeck/task-*`。 */
export function isLegacyMislabeledIntegrationBranch(
  integration?: Pick<IntegrationInfo, 'branch' | 'mode'> | null
): boolean {
  return Boolean(integration?.mode === 'merged_to_base' && isIntegrationBranch(integration.branch))
}

/** 返回可按需物化/可跨阶段继承的活跃独立集成分支：
 *  仅放行符合 `agentdeck/task-<id>` 命名且 mode 为 `integration_branch`、历史缺省（严格 `=== undefined`）
 *  或历史误标（`mode === 'merged_to_base'` 且指向 `agentdeck/task-*`）的记录；
 *  显式排除普通 `merged_to_base`（如 `main`）、`fallback_dirty`、`fallback_conflict`、`failed`、`dismissed` 与空字符串。 */
export function getResumableIntegrationBranch(
  integration?: Pick<IntegrationInfo, 'branch' | 'mode'> | null
): string | undefined {
  const branch = integration?.branch
  if (!branch || !isIntegrationBranch(branch)) return undefined
  if (
    integration.mode !== undefined
    && integration.mode !== 'integration_branch'
    && !isLegacyMislabeledIntegrationBranch(integration)
  ) {
    return undefined
  }
  return branch
}

export type GitRepositoryProbeResult =
  | { status: 'repo' }
  | { status: 'not-repo'; reason?: string }
  | { status: 'error'; reason: string }

export async function probeGitRepository(workdir: string): Promise<GitRepositoryProbeResult> {
  if (!workdir) return { status: 'not-repo', reason: 'workspace not configured' }
  let result: GitCommandResult
  try {
    result = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 15000, repoProbeEnv())
  } catch (error) {
    return { status: 'error', reason: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) {
    const detail = `${result.stderr}\n${result.stdout}`
    if (result.code === 128 && /not a git repository/i.test(detail)) {
      const marker = gitMarkerForPath(workdir)
      if (marker) {
        return { status: 'error', reason: marker.reason ?? `Git metadata exists at ${marker.path}, but Git rejected the workspace` }
      }
      return { status: 'not-repo', reason: 'workspace is not a Git worktree' }
    }
    return { status: 'error', reason: gitError(result) }
  }
  const inside = result.stdout.trim()
  if (inside === 'true') return { status: 'repo' }
  if (inside === 'false') return { status: 'not-repo', reason: 'workspace is not a Git worktree' }
  return { status: 'error', reason: `unexpected Git repository probe response: ${inside || '(empty)'}` }
}

function gitMarkerForPath(workdir: string): { path: string; reason?: string } | undefined {
  let directory: string
  try { directory = path.resolve(workdir) }
  catch (error) { return { path: workdir, reason: error instanceof Error ? error.message : String(error) } }
  while (true) {
    const markerPath = path.join(directory, '.git')
    let marker: fs.Stats
    try { marker = fs.lstatSync(markerPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { path: markerPath, reason: `could not inspect Git metadata at ${markerPath}: ${String(error)}` }
      }
      const parent = path.dirname(directory)
      if (parent === directory) return undefined
      directory = parent
      continue
    }
    if (marker.isFile()) {
      let pointer: string
      try { pointer = fs.readFileSync(markerPath, 'utf8') }
      catch (error) { return { path: markerPath, reason: `could not read Git pointer ${markerPath}: ${String(error)}` } }
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)
      if (!match) return { path: markerPath, reason: `invalid Git pointer at ${markerPath}` }
      const target = path.resolve(directory, match[1])
      try {
        if (!fs.statSync(target).isDirectory()) return { path: markerPath, reason: `Git pointer at ${markerPath} does not target a directory` }
      } catch { return { path: markerPath, reason: `Git pointer at ${markerPath} targets a missing directory` } }
    }
    return { path: markerPath }
  }
}

export async function isGitRepo(workdir: string): Promise<boolean> {
  return (await probeGitRepository(workdir)).status === 'repo'
}

export async function probeCurrentBranch(workdir: string): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
  if (!workdir) return { ok: false, reason: 'workspace not configured' }
  let result: GitCommandResult
  try {
    result = await runGit(workdir, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000, readOnlyGitEnv())
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) return { ok: false, reason: gitError(result) }
  return { ok: true, branch: result.stdout.trim() }
}

/** 分支是否存在（二层委派集成时探测子任务的集成分支） */
export async function branchExists(workdir: string, name: string): Promise<boolean> {
  if (!workdir || !name) return false
  // rev-parse --verify --quiet：存在 → 输出哈希；不存在 → 空输出
  return (await git(workdir, ['rev-parse', '--verify', '--quiet', name], 15000, readOnlyGitEnv())).trim() !== ''
}

/** 严格区分「本地分支不存在（exit 1）」与「Git 探测失败（exit 128/超时/异常）」，供启动基线门 fail-closed 裁决。 */
export async function probeBranchExists(
  workdir: string,
  name: string
): Promise<{ ok: true; exists: boolean } | { ok: false; reason: string }> {
  if (!workdir || !name) return { ok: false, reason: '缺少仓库路径或分支名' }
  const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`
  const res = await runGit(workdir, ['show-ref', '--verify', '--quiet', ref], 15000, readOnlyGitEnv())
  if (res.ok) return { ok: true, exists: true }
  if (!res.timedOut && !res.aborted && res.code === 1) return { ok: true, exists: false }
  return { ok: false, reason: gitError(res) }
}

export async function listLocalBranches(root: string): Promise<Set<string> | null> {
  const res = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], 15000, readOnlyGitEnv())
  if (!res.ok) return null
  const branches = new Set<string>()
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) branches.add(trimmed)
  }
  return branches
}

/** 解析 ref（分支名/sha）到完整 sha；不存在返回空串（续链二次集成的本轮起点基线用） */
export async function branchHead(workdir: string, ref: string): Promise<string> {
  if (!workdir || !ref) return ''
  return (await git(workdir, ['rev-parse', '--verify', '--quiet', ref], 15000, readOnlyGitEnv())).trim()
}

/** 判定 ancestorRef 是否已是 descendantRef 的祖先提交（已合过/零净新增分支跳过冗余合并） */
export async function isBranchAncestor(workdir: string, ancestorRef: string, descendantRef: string): Promise<boolean> {
  if (!workdir || !ancestorRef || !descendantRef) return false
  const result = await runGit(workdir, ['merge-base', '--is-ancestor', ancestorRef, descendantRef], 15000, readOnlyGitEnv())
  return result.ok && result.code === 0
}

/** 当前分支名；detached 时返回空 */
export async function currentBranch(workdir: string): Promise<string> {
  const result = await probeCurrentBranch(workdir)
  return result.ok ? result.branch : ''
}

export function commonGitDir(repoDir: string, gcd?: string) {
  return gcd ? path.resolve(repoDir, gcd) : path.join(repoDir, '.git')
}

export async function repositoryRoot(repoDir: string): Promise<string | null> {
  if (!(await isGitRepo(repoDir))) return null
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  return path.dirname(commonGitDir(repoDir, gcd))
}

type WorktreeAvailabilityResult = { available: boolean; repoDir?: string; reason?: string }
const WORKTREE_AVAILABILITY_TTL_MS = 5_000
const WORKTREE_AVAILABILITY_MAX_ENTRIES = 64
const worktreeAvailabilityCache = new Map<string, { value: WorktreeAvailabilityResult; at: number }>()
const worktreeAvailabilityInFlight = new Map<string, Promise<WorktreeAvailabilityResult>>()

/** Capability probe used by callers that need an explicit non-Git downgrade. */
export async function worktreeAvailability(workdir: string): Promise<WorktreeAvailabilityResult> {
  if (!workdir) return { available: false, reason: 'No workspace configured; using the shared process workspace' }
  const key = worktreePathKey(workdir)
  const now = Date.now()
  const hit = worktreeAvailabilityCache.get(key)
  if (hit && now - hit.at < WORKTREE_AVAILABILITY_TTL_MS) {
    return hit.value
  }
  const existingFlight = worktreeAvailabilityInFlight.get(key)
  if (existingFlight) return existingFlight
  const promise = (async (): Promise<WorktreeAvailabilityResult> => {
    const probe = await probeGitRepository(workdir)
    if (probe.status === 'error') {
      return { available: false, reason: `Could not verify Git workspace isolation; refusing shared-workspace dispatch: ${probe.reason}` }
    }
    if (probe.status === 'not-repo') return { available: false, reason: 'Workspace is not a Git worktree; using the shared workspace' }
    const common = await runGit(workdir, ['rev-parse', '--git-common-dir'])
    if (!common.ok || !common.stdout.trim()) {
      return { available: false, reason: `Could not resolve Git workspace root; refusing shared-workspace dispatch: ${gitError(common)}` }
    }
    const result: WorktreeAvailabilityResult = { available: true, repoDir: path.dirname(commonGitDir(workdir, common.stdout.trim())) }
    if (worktreeAvailabilityCache.size >= WORKTREE_AVAILABILITY_MAX_ENTRIES) {
      const oldest = worktreeAvailabilityCache.keys().next().value
      if (oldest !== undefined) worktreeAvailabilityCache.delete(oldest)
    }
    worktreeAvailabilityCache.set(key, { value: result, at: Date.now() })
    return result
  })().finally(() => {
    worktreeAvailabilityInFlight.delete(key)
  })
  worktreeAvailabilityInFlight.set(key, promise)
  return promise
}

function isBranchOccupiedByDetachedStateSync(wtPath: string, branch: string): boolean {
  const wtGitDir = resolveWorktreeGitDirSync(wtPath)
  if (!wtGitDir) return false
  const fullRef = `refs/heads/${branch}`
  // Git rebase（merge/apply）与 bisect 在 detached HEAD 期间仍锁定目标分支（无视本地化语言）
  for (const rel of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    try {
      const val = fs.readFileSync(path.join(wtGitDir, rel), 'utf8').trim()
      if (val === fullRef || val === branch) return true
    } catch {}
  }
  try {
    const bisect = fs.readFileSync(path.join(wtGitDir, 'BISECT_START'), 'utf8').trim()
    if (bisect === branch || bisect === fullRef) return true
  } catch {}
  return false
}

export async function isBranchCheckedOut(repoDir: string, branch: string): Promise<{ ok: boolean; checkedOut: boolean }> {
  const probe = await runGitWithLockRetry(repoDir, ['worktree', 'list', '--porcelain', '-z'], 30000, readOnlyGitEnv(), true)
  if (!probe.ok) return { ok: false, checkedOut: true }
  const needle = `branch refs/heads/${branch}`
  let currentWtPath = ''
  let currentDetached = false
  const flushEntry = (): boolean => {
    const occupied = Boolean(currentWtPath && currentDetached && isBranchOccupiedByDetachedStateSync(currentWtPath, branch))
    currentWtPath = ''
    currentDetached = false
    return occupied
  }
  for (const token of probe.stdout.split('\0')) {
    if (!token) {
      if (flushEntry()) return { ok: true, checkedOut: true }
      continue
    }
    if (token.startsWith('worktree ')) {
      if (flushEntry()) return { ok: true, checkedOut: true }
      currentWtPath = token.slice('worktree '.length)
    } else if (token === needle) {
      return { ok: true, checkedOut: true }
    } else if (token === 'detached') {
      currentDetached = true
    }
  }
  if (flushEntry()) return { ok: true, checkedOut: true }
  return { ok: true, checkedOut: false }
}
