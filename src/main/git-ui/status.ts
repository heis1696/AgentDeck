import path from 'node:path'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parsePorcelainV2Z, sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitActiveTaskBadge,
  GitBranchSummary,
  GitConflictKind,
  GitConflictMarker,
  GitDirOwnership,
  GitRepoSummaryItem,
  GitUiResult,
  GitWorkbenchStatus,
  ParsedPorcelainV2
} from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import { scanWorktreeMarkers } from './conflict'
import { detectStaleLock } from './guard'
import { resolveRemoteOrigin } from './sync'

export interface ReadContext {
  dir: string
  repoDir: string
  gitDir?: string
  ownership: GitDirOwnership
  activeTasks: GitActiveTaskBadge[]
  managedTask?: GitWorkbenchStatus['managedTask']
  conflictKind?: GitConflictKind
  pendingIntegrationCount: number
  pendingIntegrationUnknown?: boolean
  git: (args: string[], opts?: { maxBytes?: number; captureBuffer?: boolean }) => Promise<{
    ok: boolean
    stdout: string
    stderr: string
    truncated: boolean
    code: number | null
    outputId?: string
    stdoutBuffer?: Buffer
  }>
}

const STATUS_MAX_BYTES = 32 * 1024 * 1024
const BRANCH_MAX_BYTES = 2 * 1024 * 1024
const REPO_CONCURRENCY = 4

type GitReadResult = Awaited<ReturnType<ReadContext['git']>>

let activeReads = 0
const readQueue: Array<() => void> = []

async function runRead(ctx: ReadContext, args: string[], opts: { maxBytes: number }): Promise<GitReadResult> {
  await new Promise<void>((resolve) => {
    if (activeReads < REPO_CONCURRENCY) {
      activeReads++
      resolve()
    } else {
      readQueue.push(resolve)
    }
  })
  try {
    return await ctx.git(args, opts)
  } finally {
    const next = readQueue.shift()
    if (next) next()
    else activeReads--
  }
}

function gitError(result: GitReadResult): string {
  return sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || 'Git 命令执行失败').slice(0, 2000)
}

function completeStatusOutput(raw: string, truncated: boolean): string {
  if (!truncated) return raw
  const end = raw.lastIndexOf('\0')
  if (end < 0) return ''
  const complete = raw.slice(0, end + 1)
  let offset = 0
  while (offset < complete.length) {
    const next = complete.indexOf('\0', offset)
    if (next < 0) break
    if (complete.startsWith('2 ', offset)) {
      const originalEnd = complete.indexOf('\0', next + 1)
      if (originalEnd < 0) return complete.slice(0, offset)
      offset = originalEnd + 1
    } else {
      offset = next + 1
    }
  }
  return complete
}

// 同一轮目录检查的工作区与集成摘要共用 Git 原始输出，分别处理截断与文件上限。
const pendingStatus = new WeakMap<ReadContext, Promise<GitReadResult>>()

export function readPorcelain(ctx: ReadContext) {
  const pending = pendingStatus.get(ctx)
  if (pending) return pending
  const request = runRead(ctx, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], { maxBytes: STATUS_MAX_BYTES })
    .finally(() => pendingStatus.delete(ctx))
  pendingStatus.set(ctx, request)
  return request
}

async function readStatus(ctx: ReadContext): Promise<GitUiResult<{ parsed: ParsedPorcelainV2; raw: string; sourceTruncated: boolean }>> {
  if (ctx.ownership === 'not-a-repo') return { ok: false, code: 'not-a-repo', error: '当前目录不是 Git 仓库' }
  const result = await readPorcelain(ctx)
  if ((!result.ok && !result.truncated) || !result.stdout) return { ok: false, code: 'git-failed', error: gitError(result) }
  const raw = completeStatusOutput(result.stdout, result.truncated)
  const parsed = parsePorcelainV2Z(raw, 2000)
  if (!parsed.headSha && !parsed.unborn) return { ok: false, code: 'git-failed', error: '无法读取完整的 Git 分支状态' }
  parsed.truncated ||= result.truncated
  return { ok: true, data: { parsed, raw, sourceTruncated: result.truncated } }
}

/** 供 commitChanges 与 status 共用的最小 git 运行器形状 */
export type StagedTokenGit = (args: string[], opts?: { maxBytes?: number }) => Promise<{ ok: boolean; stdout: string; truncated: boolean }>

/**
 * 对暂存内容做稳定 SHA-256（不写对象库）：哈希 `git diff --cached --raw` 的
 * OID / mode / 状态 / 路径。同样内容得到同样 token，任何暂存区变化都会改变 token。
 */
export async function computeStagedToken(git: StagedTokenGit): Promise<string | undefined> {
  const diff = await git(['diff', '--cached', '--raw', '--no-abbrev', '--no-ext-diff', '--no-textconv', '-z'], { maxBytes: 64 * 1024 * 1024 })
  if (!diff.ok || diff.truncated) return undefined
  return createHash('sha256').update(diff.stdout).digest('hex')
}

/** 首屏 markerFiles：只扫已改动、非冲突、非二进制的工作区文件，限制文件数与总字节 */
async function computeMarkerFiles(ctx: ReadContext, parsed: ParsedPorcelainV2): Promise<GitConflictMarker[] | undefined> {
  if (parsed.truncated) return undefined
  const changed = new Map<string, string>()
  for (const entry of [...parsed.staged, ...parsed.unstaged]) {
    if (parsed.conflictFiles.includes(entry.path)) continue
    if (entry.staged === 'D' && entry.unstaged === 'D') continue
    changed.set(entry.path, entry.path)
  }
  if (!changed.size) return undefined
  const markers = await scanWorktreeMarkers(ctx.dir, [...changed.keys()], { maxFiles: 100, maxBytes: 4 * 1024 * 1024 })
  return markers.length ? markers : undefined
}

function parseBranches(raw: string, parsed: ParsedPorcelainV2, truncated: boolean): GitBranchSummary[] {
  const lines = raw.split('\n')
  if (truncated && !raw.endsWith('\n')) lines.pop()
  const branches: GitBranchSummary[] = []
  for (const line of lines) {
    if (!line) continue
    const [name, head, upstream, track, direction] = line.split('\0')
    if (!name || direction === undefined) continue
    const numbers = (track.match(/\d+/g) || []).map(Number)
    let ahead = 0
    let behind = 0
    if (direction === '<>') {
      ahead = numbers[0] || 0
      behind = numbers[1] || 0
    } else if (direction === '>') {
      ahead = numbers[0] || 0
    } else if (direction === '<') {
      behind = numbers[0] || 0
    }
    const current = head === '*'
    branches.push({
      name,
      current,
      ...(upstream ? { upstream } : {}),
      ahead: current ? parsed.ahead : ahead,
      behind: current ? parsed.behind : behind,
      isIntegration: name.startsWith('agentdeck/task-')
    })
  }
  if (parsed.unborn && parsed.branch && !branches.some((branch) => branch.name === parsed.branch)) {
    branches.unshift({ name: parsed.branch, current: true, ahead: 0, behind: 0, isIntegration: parsed.branch.startsWith('agentdeck/task-') })
  }
  return branches
}

async function fillNumstat(ctx: ReadContext, entries: ParsedPorcelainV2['staged'], cached: boolean) {
  if (!entries.length) return
  const result = await runRead(ctx, ['diff', ...(cached ? ['--cached'] : []), '--numstat', '-z', '--no-renames'], { maxBytes: STATUS_MAX_BYTES }).catch(() => null)
  if (!result?.ok || result.truncated) return
  const byPath = new Map(entries.map(entry => [entry.path, entry]))
  for (const line of result.stdout.split('\0')) {
    const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(line)
    if (!match) continue
    const entry = byPath.get(match[3])
    if (!entry || entry.conflicted) continue
    entry.additions = Number(match[1])
    entry.deletions = Number(match[2])
  }
}

async function readPendingMerge(ctx: ReadContext, parsed: ParsedPorcelainV2): Promise<GitWorkbenchStatus['pendingMerge']> {
  if (ctx.conflictKind !== 'merge') return
  const merge = await runRead(ctx, ['rev-parse', '--verify', 'MERGE_HEAD'], { maxBytes: 128 })
  const headSha = merge.stdout.trim()
  if (!merge.ok || merge.truncated || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha)) return
  const upstream = parsed.upstream && await runRead(ctx, ['rev-parse', '--verify', '@{upstream}'], { maxBytes: 128 })
  const source = upstream && upstream.ok && upstream.stdout.trim() === headSha ? parsed.upstream : headSha.slice(0, 12)
  return { headSha, message: `Merge ${source} into ${parsed.branch || 'HEAD'}` }
}

/** 变基进行中的进度（读 rebase-merge 的 msgnum 与 end）；文件缺失或非数字则不输出该字段 */
async function readConflictProgress(ctx: ReadContext): Promise<GitWorkbenchStatus['conflictProgress']> {
  if (ctx.conflictKind !== 'rebase' || !ctx.gitDir) return undefined
  try {
    const [msgnum, end] = await Promise.all([
      readFile(path.join(ctx.gitDir, 'rebase-merge', 'msgnum'), 'utf8'),
      readFile(path.join(ctx.gitDir, 'rebase-merge', 'end'), 'utf8')
    ])
    const step = Number.parseInt(msgnum.trim(), 10)
    const total = Number.parseInt(end.trim(), 10)
    if (!Number.isSafeInteger(step) || !Number.isSafeInteger(total) || step < 1 || total < 1) return undefined
    return { step, total }
  } catch {
    return undefined
  }
}

export async function getStatus(ctx: ReadContext): Promise<GitUiResult<GitWorkbenchStatus>> {
  try {
    if (ctx.ownership === 'not-a-repo') return { ok: false, code: 'not-a-repo', error: '当前目录不是 Git 仓库' }
    const statusRequest = readStatus(ctx)
    const remoteRequest = resolveRemoteOrigin(
      (args, opts) => runRead(ctx, args, { maxBytes: opts?.maxBytes ?? 16 * 1024 }).then(r => ({ ...r, cancelled: false })),
      { currentBranch: statusRequest.then(result => result.ok ? result.data.parsed.branch ?? '' : '', () => '') }
    )
    const [status, branchResult] = await Promise.all([
      statusRequest,
      runRead(ctx, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(upstream:trackshort)%00', 'refs/heads/'], { maxBytes: BRANCH_MAX_BYTES })
    ])
    if (!status.ok) return status
    const { parsed } = status.data
    if (!branchResult.ok && !branchResult.truncated) return { ok: false, code: 'git-failed', error: gitError(branchResult) }
    const numstat = !parsed.unborn && !parsed.truncated && !branchResult.truncated && parsed.staged.length + parsed.unstaged.length <= 200
    const [commitResult, remoteOrigin, pendingMerge, indexLock, , , markerFiles, stagedToken, conflictProgress] = await Promise.all([
      parsed.unborn ? Promise.resolve(null) : runRead(ctx, ['log', '-1', '--format=%H%x00%h%x00%s%x00%an%x00%aI'], { maxBytes: 64 * 1024 }),
      remoteRequest,
      readPendingMerge(ctx, parsed),
      ctx.gitDir ? detectStaleLock(ctx.gitDir, ctx.repoDir).catch(() => undefined) : Promise.resolve(undefined),
      numstat && fillNumstat(ctx, parsed.unstaged, false),
      numstat && fillNumstat(ctx, parsed.staged, true),
      computeMarkerFiles(ctx, parsed),
      parsed.staged.length ? computeStagedToken((args, opts) => runRead(ctx, args, { maxBytes: opts?.maxBytes ?? 16 * 1024 })) : Promise.resolve(undefined),
      readConflictProgress(ctx)
    ])
    if (commitResult && (!commitResult.ok || commitResult.truncated)) return { ok: false, code: 'git-failed', error: gitError(commitResult) }
    const commitFields = commitResult?.stdout.replace(/\r?\n$/, '').split('\0')
    if (commitResult && (!commitFields || commitFields.length < 5 || !commitFields[0])) {
      return { ok: false, code: 'git-failed', error: '无法读取最近提交' }
    }
    const readOnlyReason = ctx.ownership === 'readonly-managed'
      ? '托管工作树只读'
      : ctx.ownership === 'locked-by-task' ? '工作区被活跃任务占用' : undefined
    return {
      ok: true,
      data: {
        dir: ctx.dir,
        repoDir: ctx.repoDir,
        ownership: ctx.ownership,
        ...(readOnlyReason ? { readOnlyReason } : {}),
        activeTasks: ctx.activeTasks,
        ...parsed,
        ...(remoteOrigin ? { remoteOrigin } : {}),
        truncated: parsed.truncated || branchResult.truncated,
        ...(ctx.conflictKind ? { conflictKind: ctx.conflictKind } : {}),
        ...(conflictProgress ? { conflictProgress } : {}),
        ...(markerFiles ? { markerFiles: markerFiles.map(item => item.path) } : {}),
        ...(stagedToken ? { stagedToken } : {}),
        ...(indexLock ? { indexLock } : {}),
        ...(pendingMerge ? { pendingMerge } : {}),
        branches: parseBranches(branchResult.stdout, parsed, branchResult.truncated),
        ...(commitFields ? { lastCommit: { hash: commitFields[0], shortHash: commitFields[1], subject: commitFields[2], author: commitFields[3], when: commitFields[4] } } : {}),
        ...(ctx.managedTask ? { managedTask: ctx.managedTask } : {})
      }
    }
  } catch (error) {
    return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
  }
}

function statusCounts(raw: string): { staged: number; unstaged: number; untracked: number; conflicted: number } {
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
  const records = raw.split('\0')
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    const kind = record[0]
    if (kind !== '?' && kind !== '1' && kind !== '2' && kind !== 'u') continue
    const fieldCount = kind === '?' ? 1 : kind === '1' ? 8 : kind === '2' ? 9 : 10
    let position = 0
    for (let field = 0; field < fieldCount; field++) {
      position = record.indexOf(' ', position)
      if (position < 0) break
      position++
    }
    if (kind === '2') index++
    if (position < 0) continue
    const file = record.slice(position).replace(/\\/g, '/').replace(/\/+$/, '')
    if (!file || file === '.agentdeck-worktrees' || file.startsWith('.agentdeck-worktrees/') || file === '.agentdeck-reports' || file.startsWith('.agentdeck-reports/')) continue
    if (kind === '?') {
      counts.untracked++
    } else if (kind === 'u') {
      counts.unstaged++
      counts.conflicted++
    } else {
      const xy = record.slice(2, 4)
      if ('MADRCUT'.includes(xy[0] || '.')) counts.staged++
      if ('MADRCUT'.includes(xy[1] || '.')) counts.unstaged++
    }
  }
  return counts
}

export async function listRepos(contexts: ReadContext[]): Promise<GitUiResult<GitRepoSummaryItem[]>> {
  try {
    const unique = new Map<string, ReadContext>()
    for (const ctx of contexts) {
      const key = sharedPathKey(ctx.repoDir || ctx.dir)
      const existing = unique.get(key)
      if (!existing || (sharedPathKey(ctx.dir) === key && sharedPathKey(existing.dir) !== key)) unique.set(key, ctx)
    }
    const repos = [...unique.values()]
    const results: GitRepoSummaryItem[] = new Array(repos.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(REPO_CONCURRENCY, repos.length) }, async () => {
      while (next < repos.length) {
        const index = next++
        const ctx = repos[index]
        const repoDir = ctx.repoDir || ctx.dir
        const base = {
          repoDir,
          name: path.basename(path.resolve(repoDir)) || repoDir,
          pendingIntegrationCount: ctx.pendingIntegrationCount,
          ...(ctx.pendingIntegrationUnknown ? { pendingIntegrationUnknown: true } : {}),
          activeTaskCount: ctx.activeTasks.length,
          ...(ctx.conflictKind ? { conflictKind: ctx.conflictKind } : {})
        }
        if (ctx.ownership === 'not-a-repo') {
          results[index] = { ...base, isRepo: false, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
          continue
        }
        const status = await readStatus(ctx).catch(() => null)
        if (!status?.ok || status.data.sourceTruncated) continue
        const { parsed, raw } = status.data
        const counts = parsed.truncated ? statusCounts(raw) : {
          staged: parsed.staged.length,
          unstaged: parsed.unstaged.length,
          untracked: parsed.untracked.length,
          conflicted: parsed.conflictFiles.length
        }
        results[index] = { ...base, isRepo: true, branch: parsed.branch, detached: parsed.detached, ahead: parsed.ahead, behind: parsed.behind, ...counts }
      }
    }))
    return { ok: true, data: results.filter(Boolean) }
  } catch (error) {
    return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
  }
}
