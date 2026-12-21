import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { normalizeGitCredentialHost, sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitAiCommitMsgInput, GitApplyHunkInput, GitApplyLinesInput, GitBlameRequest, GitBranchOpInput,
  GitChangedEvent, GitClearStaleLockData, GitClearStaleLockInput, GitCommitDetailRequest, GitCommitInput, GitCommitOpInput, GitCompareRefsRequest,
  GitConflictActionInput, GitConflictResolveSideInput, GitCredentialDeleteInput, GitCredentialEntry,
  GitCredentialListData, GitCredentialSaveInput, GitCredentialSystemLoginData, GitCredentialSystemLoginInput,
  GitDiscardInput, GitDismissIntegrationInput, GitDispatchAgentInput,
  GitFetchAllData, GitFetchAllInput, GitFetchAllItemResult, GitFetchAllProgressEvent, GitIgnoreInput,
  GitLogRequest, GitMergeIntegrationData, GitMergeIntegrationInput, GitOutputEntry, GitRevealFileInput,
  GitStageInput, GitStashOpInput, GitSyncInput, GitTagOpInput, GitUiBridge, GitUiDiffRequest, GitUiResult
} from '../../shared/git-ui'
import { isManagedWorktreePath, sharedPathKey } from '../../shared/path-key'
import { dispatchGitAgent, generateCommitMessage, type GitAiDeps } from './ai'
import { commitChanges, conflictAbort, conflictContinue, conflictResolveSide, discardFiles, stageFiles, unstageFiles, type WriteContext } from './commit'
import { GitCredentialVault, type GitCredentialCrypto } from './credentials'
import { getDiff } from './diff'
import { runGitStream } from './exec'
import { clearStaleIndexLock, detectConflict, guardDirectory, GuardError, requireKnownRepo, requireWritable, type RepoContext } from './guard'
import { dismissIntegration, getIntegrations, mergeIntegration, type IntegrationDeps } from './integration'
import { withRepoWriteLock } from './lock'
import { getLog, getCommitDetail, commitOp, compareRefs, getBlame } from './log'
import { GitOutput } from './output'
import { applyHunk, applyLines } from './patch'
import { getRefs, branchOp, tagOp, stashOp, ignoreFiles, revealFile } from './refs'
import { getStatus, listRepos } from './status'
import { sync, resolveRemoteTarget } from './sync'

export interface GitWorkbenchDeps extends Omit<IntegrationDeps, 'output'> {
  userData: string
  recentDirs: () => readonly string[] | Promise<readonly string[]>
  trashItem: (file: string) => Promise<void>
  showItemInFolder: (file: string) => void
  openPath: (dir: string) => Promise<string>
  credentialCrypto?: GitCredentialCrypto
  ai: Omit<GitAiDeps, 'git'>
}

const DEFAULT_DISPOSE_WRITE_GRACE_MS = 4_000
const DISPOSE_ABORT_SETTLE_MS = 500

interface TrackedOperation {
  controller: AbortController
  writing: boolean
  settled: Promise<void>
  resolveSettled: () => void
}

export class GitWorkbenchService implements GitUiBridge {
  private readonly ports: IntegrationDeps
  private readonly credentials: GitCredentialVault
  private readonly operations = new Map<string, TrackedOperation>()
  private readonly activeWrites = new Set<Promise<void>>()
  private readonly changed = new Set<(event: GitChangedEvent) => void>()
  private readonly fetchAllProgress = new Set<(event: GitFetchAllProgressEvent) => void>()
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(private readonly deps: GitWorkbenchDeps) {
    this.ports = { store: deps.store, issueStore: deps.issueStore, runner: deps.runner, output: new GitOutput(deps.userData) }
    this.credentials = new GitCredentialVault(deps.userData, deps.credentialCrypto)
  }

  hasActiveWriteOperations(): boolean {
    if (this.activeWrites.size > 0) return true
    for (const op of this.operations.values()) {
      if (op.writing) return true
    }
    return false
  }

  private setOperationWriting(opId: string, writing: boolean) {
    const op = this.operations.get(opId)
    if (op) op.writing = writing
  }

  onOutput(callback: (entry: GitOutputEntry) => void) { return this.ports.output.subscribe(callback) }
  onChanged(callback: (event: GitChangedEvent) => void) {
    this.changed.add(callback)
    return () => { this.changed.delete(callback) }
  }
  onFetchAllProgress(callback: (event: GitFetchAllProgressEvent) => void) {
    this.fetchAllProgress.add(callback)
    return () => { this.fetchAllProgress.delete(callback) }
  }

  private emitFetchAllProgress(event: GitFetchAllProgressEvent) {
    if (this.disposed) return
    for (const listener of this.fetchAllProgress) {
      try { listener(event) } catch {}
    }
  }

  notifyRepoChanged(repoDir: string, reason = 'task-terminal') {
    if (!repoDir || this.disposed) return
    const event = { repoDir, reason, ts: Date.now() }
    for (const listener of this.changed) {
      try { listener(event) } catch {}
    }
  }

  dispose(graceMs = DEFAULT_DISPOSE_WRITE_GRACE_MS): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    const writingOps: Array<{ id: string; op: TrackedOperation }> = []
    for (const [id, op] of this.operations.entries()) {
      if (op.writing) {
        writingOps.push({ id, op })
      } else {
        op.controller.abort()
      }
    }
    const pendingWrites: Promise<void>[] = [
      ...writingOps.map((item) => item.op.settled),
      ...this.activeWrites
    ]
    const finalize = () => {
      this.operations.clear()
      this.changed.clear()
      this.fetchAllProgress.clear()
      this.ports.output.dispose()
    }
    if (!pendingWrites.length) {
      finalize()
      this.disposePromise = Promise.resolve()
      return this.disposePromise
    }
    const waitMs = Math.max(0, Number.isFinite(graceMs) ? graceMs : DEFAULT_DISPOSE_WRITE_GRACE_MS)
    this.disposePromise = (async () => {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.allSettled(pendingWrites),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs)
            timer.unref()
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      const remaining = writingOps.filter((item) => this.operations.has(item.id))
      if (remaining.length > 0 || this.activeWrites.size > 0) {
        console.warn(`[git-workbench] dispose grace (${waitMs}ms) expired with active local write operation(s); aborting remaining git processes`)
        for (const item of remaining) item.op.controller.abort()
        if (remaining.length > 0) {
          let settleTimer: NodeJS.Timeout | undefined
          try {
            await Promise.race([
              Promise.allSettled(remaining.map((item) => item.op.settled)),
              new Promise<void>((resolve) => {
                settleTimer = setTimeout(resolve, DISPOSE_ABORT_SETTLE_MS)
                settleTimer.unref()
              })
            ])
          } finally {
            if (settleTimer) clearTimeout(settleTimer)
          }
        }
      }
      finalize()
    })()
    return this.disposePromise
  }

  async cancelOp(opId: string) {
    const op = this.operations.get(opId)
    op?.controller.abort()
    return { ok: !!op }
  }

  private async run<T>(fn: () => Promise<GitUiResult<T>>): Promise<GitUiResult<T>> {
    try {
      if (this.disposed) throw new GuardError('cancelled', '工作台已关闭')
      return await fn()
    } catch (error) {
      return { ok: false, code: error instanceof GuardError ? error.code : 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
    }
  }

  private operation<T>(opId: string | undefined, fn: (signal: AbortSignal, id: string) => Promise<GitUiResult<T>>) {
    return this.run<T>(async () => {
      const id = opId ?? randomUUID()
      if (this.operations.has(id)) throw new GuardError('bad-request', '操作编号已被使用')
      const controller = new AbortController()
      let resolveSettled!: () => void
      const settled = new Promise<void>((resolve) => { resolveSettled = resolve })
      this.operations.set(id, { controller, writing: false, settled, resolveSettled })
      try { return await fn(controller.signal, id) } finally {
        this.operations.delete(id)
        resolveSettled()
      }
    })
  }

  private async context(dir: string) {
    const ctx = await guardDirectory(this.ports, dir, undefined, false)
    if (ctx.ownership === 'not-a-repo') throw new GuardError('not-a-repo', '当前目录不是 Git 仓库')
    return ctx
  }

  repos(recentDirs: string[]) {
    return this.run(async () => {
      const recent = await this.deps.recentDirs()
      const tasks = this.ports.store.list()
      const candidates = [...recentDirs, ...recent, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]
      const dirs = new Map<string, string>()
      for (const dir of candidates) if (dir && !isManagedWorktreePath(dir)) dirs.set(sharedPathKey(dir), dir)
      const contexts: RepoContext[] = []
      for (const dir of dirs.values()) {
        try { contexts.push(await guardDirectory(this.ports, dir, tasks)) } catch { continue }
      }
      return listRepos(contexts)
    })
  }

  status(dir: string) { return this.run(async () => getStatus(await this.context(dir))) }
  diff(input: GitUiDiffRequest) { return this.run(async () => getDiff(await this.context(input.dir), input)) }
  integrations(dir: string, mode?: 'summary') {
    return this.run(async () => getIntegrations(this.ports, (await this.context(dir)).repoDir, mode))
  }

  private async authorize(ctx: RepoContext, fetch = false) {
    if (!fetch) requireWritable(ctx)
    const recent = await this.deps.recentDirs()
    const bound = this.ports.store.list().map(task => task.worktree?.repoDir || task.workdir)
    await requireKnownRepo(ctx, [...recent, ...bound])
  }

  mergeIntegration(input: GitMergeIntegrationInput) {
    return this.run(async () => {
      const task = this.ports.store.get(input.taskId)
      const dir = task?.worktree?.repoDir || task?.workdir
      if (!dir) throw new GuardError('not-found', '任务不存在或未绑定仓库')
      const { repoDir } = await this.context(dir)
      const dispatch: Pick<GitMergeIntegrationData, 'dispatchedTaskId' | 'dispatchedTaskTitle' | 'dispatchError'> = {}
      const result = await mergeIntegration(this.ports, input, async () => {
        const current = await this.context(repoDir)
        await this.authorize(current)
        if (current.conflictKind) throw new GuardError('conflict', '请先处理当前冲突')
      }, async conflict => {
        try {
          const ctx = await this.context(repoDir)
          await this.authorize(ctx)
          const heads = await ctx.git(['rev-parse', 'HEAD', `refs/heads/${input.expectedSourceBranch}`])
          if (!heads.ok || heads.truncated || heads.stdout.trim().split(/\s+/).join(' ') !== `${input.expectedTargetSha} ${input.expectedSourceSha}` || ctx.conflictKind) {
            throw new Error('冲突来源或目标已变化')
          }
          const sent = await dispatchGitAgent(this.ai(ctx), {
            dir: ctx.dir, action: 'resolve-conflict', agentId: input.conflictAgentId,
            relatedTaskId: input.taskId, files: conflict.conflictFiles, conflictKind: 'merge',
            sourceBranch: input.expectedSourceBranch, targetBranch: conflict.targetBranch
          }, undefined, undefined, true)
          if (!sent.ok) throw new Error(sent.error)
          dispatch.dispatchedTaskId = sent.data.taskId
          dispatch.dispatchedTaskTitle = sent.data.title
        } catch {
          dispatch.dispatchError = '冲突现场已保留，但解冲突任务未创建，请核对工作区后重试派发'
        }
      })
      if (result.ok && result.data.keptConflictForAgent) Object.assign(result.data, dispatch)
      this.notifyRepoChanged(repoDir, 'merge-integration')
      return result
    })
  }

  dismissIntegration(input: GitDismissIntegrationInput) {
    return this.write(input, 'dismiss-integration', (_write, ctx) => dismissIntegration(this.ports, ctx.repoDir, input))
  }

  private write<T>(input: { dir: string; expectedHeadSha?: string; expectedBranch?: string }, reason: string,
    action: (write: WriteContext, ctx: RepoContext) => Promise<GitUiResult<T>>,
    options?: { trackWrite?: boolean }) {
    return this.run(async () => {
      const initial = await this.context(input.dir)
      if (reason !== 'fetch') requireWritable(initial)
      const trackWrite = options?.trackWrite ?? (reason !== 'fetch')
      return withRepoWriteLock(initial.dir, async () => {
        const ctx = await this.context(input.dir)
        await this.authorize(ctx, reason === 'fetch')
        if (this.disposed || ctx.gitDir !== initial.gitDir) throw new GuardError('cancelled', '仓库已变化或工作台已关闭')
        if (input.expectedHeadSha !== undefined) {
          const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'])
          if ((!head.ok && head.code !== 1) || head.stdout.trim() !== input.expectedHeadSha.toLowerCase()) {
            throw new GuardError('stale-ref', 'HEAD 已变化，请刷新后重试')
          }
        }
        if (input.expectedBranch !== undefined) {
          const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
          if (branch.truncated || (!branch.ok && branch.code !== 1) || (branch.ok ? branch.stdout.trim() : '') !== input.expectedBranch) {
            throw new GuardError('stale-ref', '当前分支已切换，请刷新后重试')
          }
        }
        const write: WriteContext = {
          gitDir: ctx.gitDir,
          git: (args, opts) => runGitStream(ctx.dir, args, { output: this.ports.output, ...opts, repoDir: ctx.repoDir }),
          trashFile: this.deps.trashItem,
          conflictKind: () => detectConflict(ctx.gitDir)
        }
        if (!trackWrite) {
          try { return await action(write, ctx) } finally { this.notifyRepoChanged(ctx.repoDir, reason) }
        }
        let resolveWrite!: () => void
        const writeDone = new Promise<void>((resolve) => { resolveWrite = resolve })
        this.activeWrites.add(writeDone)
        try {
          return await action(write, ctx)
        } finally {
          this.activeWrites.delete(writeDone)
          resolveWrite()
          this.notifyRepoChanged(ctx.repoDir, reason)
        }
      })
    })
  }

  stage(input: GitStageInput) { return this.write(input, 'stage', ctx => stageFiles(ctx, input)) }
  unstage(input: GitStageInput) { return this.write(input, 'unstage', ctx => unstageFiles(ctx, input)) }
  discard(input: GitDiscardInput) { return this.write(input, 'discard', ctx => discardFiles(ctx, input)) }
  commit(input: GitCommitInput) { return this.write(input, 'commit', ctx => commitChanges(ctx, input)) }
  clearStaleLock(input: GitClearStaleLockInput): Promise<GitUiResult<GitClearStaleLockData>> {
    return this.write(input, 'clear-stale-lock', (_write, ctx) => clearStaleIndexLock(ctx))
  }
  conflictResolveSide(input: GitConflictResolveSideInput) { return this.write(input, 'resolve', ctx => conflictResolveSide(ctx, input)) }
  conflictContinue(input: GitConflictActionInput) { return this.write(input, 'continue', ctx => conflictContinue(ctx, input)) }
  conflictAbort(input: GitConflictActionInput) { return this.write(input, 'abort', ctx => conflictAbort(ctx, input)) }
  sync(input: GitSyncInput) {
    return this.operation(input.opId, (signal, id) => this.write(input, input.op, (write, ctx) => {
      if (ctx.conflictKind && input.op !== 'fetch') throw new GuardError('conflict', '请先完成或中止当前 Git 操作')
      return sync(write, input, signal, ctx.ownership, this.credentials, {
        opId: id,
        onPhaseChange: phase => this.setOperationWriting(id, phase === 'writing')
      })
    }, { trackWrite: false }))
  }

  private ai(ctx: RepoContext): GitAiDeps {
    return { ...this.deps.ai, git: (_dir, args, opts) => runGitStream(ctx.dir, args, { ...opts, output: this.ports.output, repoDir: ctx.repoDir }) }
  }

  aiCommitMsg(input: GitAiCommitMsgInput) {
    return this.operation(input.opId, async signal => generateCommitMessage(this.ai(await this.context(input.dir)), input, signal))
  }

  dispatchAgent(input: GitDispatchAgentInput) {
    if (input.action === 'review-changes' || input.action === 'explain-commit' || input.action === 'summarize-compare') {
      return this.run(async () => {
        const ctx = await this.context(input.dir)
        const readonlyRoot = path.join(this.deps.userData, 'git-readonly-sessions')
        const shouldIsolate = async () => {
          const latest = await this.context(input.dir)
          return ctx.ownership !== 'writable-main' || latest.ownership !== 'writable-main'
        }
        return dispatchGitAgent(this.ai(ctx), { ...input, dir: ctx.dir }, readonlyRoot, shouldIsolate)
      })
    }
    return this.write(input, 'dispatch-agent', (_write, ctx) => dispatchGitAgent(this.ai(ctx), { ...input, dir: ctx.dir }))
  }

  outputList(dir: string) {
    return this.run<GitOutputEntry[]>(async () => ({ ok: true, data: this.ports.output.list((await this.context(dir)).repoDir) }))
  }

  openBackupsDir(repoDir: string) {
    return this.run<{ dir: string }>(async () => {
      const dir = await this.ports.output.backupDir((await this.context(repoDir)).repoDir)
      const error = await this.deps.openPath(dir)
      if (error) throw new GuardError('git-failed', error)
      return { ok: true, data: { dir } }
    })
  }

  log(input: GitLogRequest) { return this.run(async () => getLog(await this.context(input.dir), input)) }
  commitDetail(input: GitCommitDetailRequest) { return this.run(async () => getCommitDetail(await this.context(input.dir), input)) }
  refs(dir: string) { return this.run(async () => getRefs(await this.context(dir))) }
  branchOp(input: GitBranchOpInput) { return this.write(input, 'branch-op', write => branchOp(write, input)) }
  tagOp(input: GitTagOpInput) { return this.write(input, 'tag-op', write => tagOp(write, input)) }
  stashOp(input: GitStashOpInput) {
    if (input.op === 'show-diff') return this.run(async () => stashOp(await this.context(input.dir), input))
    return this.write(input, 'stash-op', write => stashOp(write, input))
  }
  commitOp(input: GitCommitOpInput) { return this.write(input, 'commit-op', write => commitOp(write, input)) }
  applyHunk(input: GitApplyHunkInput) { return this.write(input, 'apply-hunk', write => applyHunk(write, input)) }
  applyLines(input: GitApplyLinesInput) { return this.write(input, 'apply-lines', write => applyLines(write, input)) }
  compareRefs(input: GitCompareRefsRequest) { return this.run(async () => compareRefs(await this.context(input.dir), input)) }
  blame(input: GitBlameRequest) { return this.run(async () => getBlame(await this.context(input.dir), input)) }
  fetchAll(input: GitFetchAllInput): Promise<GitUiResult<GitFetchAllData>> {
    const opId = input.opId ?? randomUUID()
    return this.operation(opId, async (signal) => {
      if (!input || !Array.isArray(input.dirs)) throw new GuardError('bad-request', '无效的仓库列表')
      const concurrency = Math.max(1, Math.min(5, Math.floor(input.concurrency ?? 3)))
      const tasks = this.ports.store.list()
      const recent = await this.deps.recentDirs()
      const knownDirs = [...recent, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]
      const unique = new Map<string, RepoContext>()
      const rejected: GitFetchAllItemResult[] = []

      for (const rawDir of input.dirs) {
        if (!rawDir || isManagedWorktreePath(rawDir)) continue
        try {
          const ctx = await guardDirectory(this.ports, rawDir, tasks)
          if (ctx.ownership === 'not-a-repo') continue
          const key = sharedPathKey(ctx.repoDir || ctx.dir)
          if (!unique.has(key)) unique.set(key, ctx)
        } catch (error) {
          rejected.push({
            repoDir: rawDir,
            name: path.basename(path.resolve(rawDir)) || rawDir,
            ok: false,
            code: error instanceof GuardError ? error.code : 'dir-not-allowed',
            error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 500),
            durationMs: 0
          })
        }
      }

      const targets = [...unique.values()]
      const total = targets.length + rejected.length
      if (!total) {
        return { ok: true, data: { total: 0, succeeded: 0, failed: 0, cancelled: 0, results: [] } }
      }

      const results: GitFetchAllItemResult[] = new Array(targets.length)
      let next = 0
      let completed = 0
      for (const item of rejected) {
        completed++
        this.emitFetchAllProgress({ opId, repoDir: item.repoDir, name: item.name, phase: 'done', completed, total, result: item })
      }

      const runOne = async (initial: RepoContext): Promise<GitFetchAllItemResult> => {
        const startedAt = Date.now()
        const repoDir = initial.repoDir || initial.dir
        const name = path.basename(path.resolve(repoDir)) || repoDir
        if (signal.aborted || this.disposed) {
          return { repoDir, name, ok: false, code: 'cancelled', error: '批量检查已取消', cancelled: true, durationMs: 0 }
        }
        this.emitFetchAllProgress({ opId, repoDir, name, phase: 'started', completed, total })
        try {
          return await withRepoWriteLock(initial.dir, async () => {
            if (signal.aborted || this.disposed) {
              return { repoDir, name, ok: false, code: 'cancelled', error: '批量检查已取消', cancelled: true, durationMs: Date.now() - startedAt }
            }
            const ctx = await this.context(initial.dir)
            await requireKnownRepo(ctx, knownDirs)
            const write: WriteContext = {
              gitDir: ctx.gitDir,
              git: (args, opts) => runGitStream(ctx.dir, args, { output: this.ports.output, ...opts, repoDir: ctx.repoDir }),
              trashFile: this.deps.trashItem,
              conflictKind: () => detectConflict(ctx.gitDir)
            }
            const fetched = await sync(write, { dir: ctx.dir, op: 'fetch' }, signal, ctx.ownership, this.credentials)
            if (fetched.ok) {
              const refreshed = await listRepos([ctx]).catch(() => null)
              const repo = refreshed?.ok ? refreshed.data[0] : undefined
              this.notifyRepoChanged(ctx.repoDir, 'fetch')
              return {
                repoDir,
                name,
                ok: true,
                summary: fetched.data.summary,
                durationMs: Date.now() - startedAt,
                ...(repo ? { repo } : {})
              }
            }
            return {
              repoDir,
              name,
              ok: false,
              code: fetched.code,
              error: fetched.error,
              ...(fetched.authRequired ? { authRequired: true } : {}),
              ...(fetched.authHost ? { authHost: fetched.authHost } : {}),
              ...(fetched.cancelled || fetched.code === 'cancelled' ? { cancelled: true } : {}),
              durationMs: Date.now() - startedAt
            }
          })
        } catch (error) {
          const isCancelled = signal.aborted || (error instanceof GuardError && error.code === 'cancelled')
          return {
            repoDir,
            name,
            ok: false,
            code: isCancelled ? 'cancelled' : error instanceof GuardError ? error.code : 'git-failed',
            error: isCancelled ? '批量检查已取消' : sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 500),
            ...(isCancelled ? { cancelled: true } : {}),
            durationMs: Date.now() - startedAt
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
        while (next < targets.length) {
          const idx = next++
          const item = await runOne(targets[idx])
          results[idx] = item
          completed++
          this.emitFetchAllProgress({ opId, repoDir: item.repoDir, name: item.name, phase: 'done', completed, total, result: item })
        }
      }))

      const allResults = [...results, ...rejected]
      const succeeded = allResults.filter(item => item.ok).length
      const cancelled = allResults.filter(item => !item.ok && (item.cancelled || item.code === 'cancelled')).length
      const failed = allResults.length - succeeded - cancelled
      return { ok: true, data: { total: allResults.length, succeeded, failed, cancelled, results: allResults } }
    })
  }
  ignoreFile(input: GitIgnoreInput) { return this.write(input, 'ignore-file', write => ignoreFiles(write, input)) }
  revealFile(input: GitRevealFileInput) {
    return this.run(async () => revealFile(await this.context(input.dir), input, this.deps.showItemInFolder, this.deps.openPath))
  }
  credentialList(): Promise<GitUiResult<GitCredentialListData>> {
    return this.run(() => this.credentials.list())
  }
  credentialSave(input: GitCredentialSaveInput): Promise<GitUiResult<GitCredentialEntry>> {
    return this.run(() => this.credentials.save(input))
  }
  credentialDelete(input: GitCredentialDeleteInput): Promise<GitUiResult<{ deleted: boolean }>> {
    return this.run(() => this.credentials.delete(input))
  }
  credentialSystemLogin(input: GitCredentialSystemLoginInput): Promise<GitUiResult<GitCredentialSystemLoginData>> {
    return this.operation(input.opId, async signal => {
      // 若传入仓库目录：校验仓库合法性后解析远端；远端 Origin 与目标 host 匹配才走只读 ls-remote 真实验证
      let verifyRepo: { dir: string; remoteTarget: string } | undefined
      const host = normalizeGitCredentialHost(input.host)
      if (input.dir) {
        const ctx = await this.context(input.dir)
        await this.authorize(ctx, true)
        const target = await resolveRemoteTarget(
          (args, opts) => runGitStream(ctx.dir, args, { ...opts, repoDir: ctx.repoDir }),
          { signal }
        )
        if (target && host && target.origin === host) {
          verifyRepo = { dir: ctx.dir, remoteTarget: target.remoteName }
        }
      }
      return this.credentials.interactiveSystemLogin(input, { signal, ...(verifyRepo ? { verifyRepo } : {}) })
    })
  }
}
