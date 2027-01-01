import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { normalizeGitCredentialHost, sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitAiCommitMsgInput, GitApplyDeliveryInput, GitApplyHunkInput, GitApplyLinesInput, GitBlameRequest, GitBranchOpInput,
  GitChangedEvent, GitClearStaleLockData, GitClearStaleLockInput, GitCommitDetailRequest, GitCommitInput, GitCommitOpInput, GitCompareRefsRequest,
  GitConflictActionInput, GitConflictResolveSideInput, GitConflictVersionsRequest, GitCredentialDeleteInput, GitCredentialEntry,
  GitCredentialListData, GitCredentialSaveInput, GitCredentialSystemLoginData, GitCredentialSystemLoginInput,
  GitDiscardInput, GitDismissIntegrationInput, GitDispatchAgentInput,
  GitFetchAllData, GitFetchAllInput, GitFetchAllItemResult, GitFetchAllProgressEvent, GitIgnoreInput,
  GitLogRequest, GitMergeIntegrationData, GitMergeIntegrationInput, GitMergePreviewData, GitMergePreviewRequest, GitOpLogData, GitOpLogEntry, GitOpUndoData, GitOpUndoInput, GitOutputEntry,
  GitRebasePlanData, GitRebasePlanRequest, GitRestackData, GitRestackInput, GitRestackPlanData, GitRestackPlanRequest, GitRevealFileInput,
  GitStageInput, GitStashOpInput, GitSyncInput, GitTagOpInput, GitUiBridge, GitUiDiffRequest, GitUiResult, GitWorktreeListData, GitWorktreeOpData, GitWorktreeOpInput
} from '../../shared/git-ui'
import { isManagedWorktreePath, sharedPathKey } from '../../shared/path-key'
import { dispatchGitAgent, generateCommitMessage, type GitAiDeps } from './ai'
import { commitChanges, conflictAbort, conflictContinue, conflictResolveSide, discardFiles, stageFiles, unstageFiles, type WriteContext } from './commit'
import { getConflictVersions } from './conflict'
import { GitCredentialVault, type GitCredentialCrypto } from './credentials'
import { applyDelivery } from './delivery-apply'
import type { DeliveryHistoryInput, DeliveryRestoreInput } from '../../shared/git-ui/types-history'
import type { HistoryDeps } from './history-contract'
import { organizeHistory, previewHistory } from './delivery-history'
import { inspectHistorySource } from './history-inspect'
import { listRecoveries, restoreHistory } from './history-recovery'
import { getDiff } from './diff'
import { runGitStream } from './exec'
import { clearStaleIndexLock, detectConflict, guardDirectory, GuardError, requireKnownRepo, requireWritable, type RepoContext } from './guard'
import { dismissIntegration, getIntegrations, mergeIntegration, type IntegrationDeps } from './integration'
import { withRepoWriteLock } from './lock'
import { getLog, getCommitDetail, commitOp, compareRefs, getBlame } from './log'
import { GitOpLog, newOpLogId, opDetail, runUndoEntry, type GitOpLogMeta } from './op-log'
import { GitOutput } from './output'
import { applyHunk, applyLines } from './patch'
import { getRefs, branchOp, tagOp, stashOp, ignoreFiles, revealFile } from './refs'
import { planRebase } from './rebase-plan'
import { planRestack, restack } from './restack'
import { getStatus, listRepos, readPorcelain } from './status'
import { sync, resolveRemoteTarget } from './sync'
import { listWorktrees, worktreeOp, worktreeReveal, type WorktreeDeps } from './worktrees'

export type GitWorkbenchDeps = Omit<IntegrationDeps, 'output'> & HistoryDeps & {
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
  private readonly opLogStore: GitOpLog
  private readonly operations = new Map<string, TrackedOperation>()
  private readonly activeWrites = new Set<Promise<void>>()
  private readonly pendingReads = new Map<string, Promise<RepoContext>>()
  private readonly changed = new Set<(event: GitChangedEvent) => void>()
  private readonly fetchAllProgress = new Set<(event: GitFetchAllProgressEvent) => void>()
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(private readonly deps: GitWorkbenchDeps) {
    this.ports = { store: deps.store, issueStore: deps.issueStore, runner: deps.runner, output: new GitOutput(deps.userData) }
    this.credentials = new GitCredentialVault(deps.userData, deps.credentialCrypto)
    this.opLogStore = new GitOpLog(deps.userData)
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
    // 路径可能是别名、子目录或关联工作树，通知后不复用任何旧探针。
    this.pendingReads.clear()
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
    const finalize = async () => {
      this.operations.clear()
      this.changed.clear()
      this.fetchAllProgress.clear()
      this.ports.output.dispose()
      // 操作日志余量落盘后再结束 dispose，保证下一次服务能从盘上读到全部条目
      await this.opLogStore.dispose()
    }
    if (!pendingWrites.length) {
      this.disposePromise = finalize()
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
      await finalize()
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

  // 只合并同一原始路径上仍在执行的界面读探针。写入、授权及锁内复核始终独立。
  private readContext(dir: string) {
    const pending = this.pendingReads.get(dir)
    if (pending) return pending
    const request = this.context(dir).finally(() => {
      if (this.pendingReads.get(dir) === request) this.pendingReads.delete(dir)
    })
    this.pendingReads.set(dir, request)
    return request
  }

  repos(recentDirs: string[]) {
    return this.run(async () => {
      const recent = await this.deps.recentDirs()
      const tasks = this.ports.store.list()
      const candidates = [...recentDirs, ...recent, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]
      const dirs = new Map<string, string>()
      for (const dir of candidates) if (dir && !isManagedWorktreePath(dir)) dirs.set(sharedPathKey(dir), dir)
      const paths = [...dirs.values()]
      const contexts: (RepoContext | undefined)[] = new Array(paths.length)
      let next = 0
      await Promise.all(Array.from({ length: Math.min(4, paths.length) }, async () => {
        while (next < paths.length) {
          const index = next++
          contexts[index] = await guardDirectory(this.ports, paths[index], tasks).catch(() => undefined)
        }
      }))
      return listRepos(contexts.filter((ctx): ctx is RepoContext => !!ctx))
    })
  }

  status(dir: string) { return this.run(async () => getStatus(await this.readContext(dir))) }
  diff(input: GitUiDiffRequest) { return this.run(async () => getDiff(await this.readContext(input.dir), input)) }
  integrations(dir: string, mode?: 'summary') {
    return this.run(async () => {
      const ctx = await this.readContext(dir)
      const summary = mode === 'summary' && ctx.repoDir === ctx.dir ? () => readPorcelain(ctx) : undefined
      return getIntegrations(this.ports, ctx.repoDir, mode, summary)
    })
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

  previewDeliveryHistory(dir: string) {
    return this.run(async () => {
      const ctx = await this.readContext(dir)
      await this.authorize(ctx, true)
      const [preview, recoveries] = await Promise.all([
        previewHistory(this.deps, ctx.repoDir, inspectHistorySource),
        listRecoveries(this.deps, ctx.repoDir)
      ])
      return { ok: true, data: { ...preview, recoveries } }
    })
  }

  organizeDeliveryHistory(input: DeliveryHistoryInput) {
    return this.write(input, 'organize-delivery-history', (_write, ctx) =>
      organizeHistory(this.deps, ctx.repoDir, input, inspectHistorySource))
  }

  restoreDeliveryArchive(input: DeliveryRestoreInput) {
    return this.write(input, 'restore-delivery-archive', (_write, ctx) =>
      restoreHistory(this.deps, ctx.repoDir, input))
  }

  applyDelivery(input: GitApplyDeliveryInput) {
    return this.write(input, 'apply-delivery', (_write, ctx) => applyDelivery(this.ports, ctx, input))
  }

  private write<T>(input: { dir: string; expectedHeadSha?: string; expectedBranch?: string }, reason: string,
    action: (write: WriteContext, ctx: RepoContext, logId: string) => Promise<GitUiResult<T>>,
    options?: { trackWrite?: boolean; opLog?: GitOpLogMeta }) {
    return this.run(async () => {
      const initial = await this.context(input.dir)
      if (reason !== 'fetch') requireWritable(initial)
      const trackWrite = options?.trackWrite ?? (reason !== 'fetch')
      return withRepoWriteLock(initial.dir, async () => {
        const ctx = await this.context(input.dir)
        await this.authorize(ctx, reason === 'fetch')
        if (this.disposed || ctx.gitDir !== initial.gitDir) throw new GuardError('cancelled', '仓库已变化或工作台已关闭')
        const [head, branch] = await Promise.all([
          input.expectedHeadSha !== undefined ? ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD']) : undefined,
          input.expectedBranch !== undefined ? ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD']) : undefined
        ])
        if (head && input.expectedHeadSha !== undefined) {
          if ((!head.ok && head.code !== 1) || head.stdout.trim() !== input.expectedHeadSha.toLowerCase()) {
            throw new GuardError('stale-ref', 'HEAD 已变化，请刷新后重试')
          }
        }
        if (branch) {
          if (branch.truncated || (!branch.ok && branch.code !== 1) || (branch.ok ? branch.stdout.trim() : '') !== input.expectedBranch) {
            throw new GuardError('stale-ref', '当前分支已切换，请刷新后重试')
          }
        }
        // 写入边界复核：业务预检离真正写入太远，外部 Git 可在其后切换分支或提交；
        // 在本次操作首个写调用（readOnly: false）前再读一次 HEAD 与分支，之后不重复，只读调用不触发
        let boundaryChecked = false
        const write: WriteContext = {
          gitDir: ctx.gitDir,
          git: (args, opts) => {
            const passthrough = () => runGitStream(ctx.dir, args, { output: this.ports.output, ...opts, repoDir: ctx.repoDir })
            if (opts?.readOnly !== false || boundaryChecked) return passthrough()
            boundaryChecked = true
            if (input.expectedHeadSha === undefined && input.expectedBranch === undefined) return passthrough()
            return (async () => {
              const [head, branch] = await Promise.all([
                input.expectedHeadSha !== undefined ? ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD']) : undefined,
                input.expectedBranch !== undefined ? ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD']) : undefined
              ])
              if (head && input.expectedHeadSha !== undefined) {
                if ((!head.ok && head.code !== 1) || head.stdout.trim() !== input.expectedHeadSha.toLowerCase()) {
                  throw new GuardError('stale-ref', 'HEAD 已变化，请刷新后重试')
                }
              }
              if (branch) {
                if (branch.truncated || (!branch.ok && branch.code !== 1) || (branch.ok ? branch.stdout.trim() : '') !== input.expectedBranch) {
                  throw new GuardError('stale-ref', '当前分支已切换，请刷新后重试')
                }
              }
              return passthrough()
            })()
          },
          trashFile: this.deps.trashItem,
          conflictKind: () => detectConflict(ctx.gitDir),
          output: this.ports.output
        }
        // 阶段 3 操作日志漏斗：before 快照 → action → after 快照 → 差分落盘；
        // 快照 / 落盘 / onEntry 的任何异常只 warn，绝不影响写操作本身
        const logMeta = options?.opLog
        const logDetail = logMeta?.detail ?? opDetail(reason, input)
        const logId = newOpLogId()
        const capture = await this.opLogStore.capture(ctx.git, logId, reason, input)
        const finishLog = async (ok: boolean) => {
          try {
            const entry = await this.opLogStore.finish(ctx.git, logId, ctx.repoDir, reason, ok, capture, logMeta, logDetail)
            if (entry && logMeta?.onEntry) await logMeta.onEntry(entry)
          } catch (error) { console.warn('[git-oplog] 记录失败（不影响本次写操作）:', error instanceof Error ? error.message : String(error)) }
        }
        if (!trackWrite) {
          try {
            const result = await action(write, ctx, logId)
            await finishLog(result.ok)
            return result
          } catch (error) {
            await finishLog(false)
            throw error
          } finally {
            this.notifyRepoChanged(ctx.repoDir, reason)
          }
        }
        let resolveWrite!: () => void
        const writeDone = new Promise<void>((resolve) => { resolveWrite = resolve })
        this.activeWrites.add(writeDone)
        try {
          let result: GitUiResult<T>
          try {
            result = await action(write, ctx, logId)
          } catch (error) {
            await finishLog(false)
            throw error
          }
          await finishLog(result.ok)
          return result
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
  conflictVersions(input: GitConflictVersionsRequest) { return this.run(async () => getConflictVersions(await this.context(input.dir), input)) }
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
    return this.run<GitOutputEntry[]>(async () => ({ ok: true, data: this.ports.output.list((await this.readContext(dir)).repoDir) }))
  }

  openBackupsDir(repoDir: string) {
    return this.run<{ dir: string }>(async () => {
      const dir = await this.ports.output.backupDir((await this.context(repoDir)).repoDir)
      const error = await this.deps.openPath(dir)
      if (error) throw new GuardError('git-failed', error)
      return { ok: true, data: { dir } }
    })
  }

  log(input: GitLogRequest) { return this.run(async () => getLog(await this.readContext(input.dir), input)) }
  commitDetail(input: GitCommitDetailRequest) { return this.run(async () => getCommitDetail(await this.readContext(input.dir), input)) }
  refs(dir: string) { return this.run(async () => getRefs(await this.readContext(dir))) }
  branchOp(input: GitBranchOpInput) { return this.write(input, 'branch-op', write => branchOp(write, input)) }
  tagOp(input: GitTagOpInput) { return this.write(input, 'tag-op', write => tagOp(write, input)) }
  stashOp(input: GitStashOpInput) {
    if (input.op === 'show-diff') return this.run(async () => stashOp(await this.context(input.dir), input))
    return this.write(input, 'stash-op', write => stashOp(write, input))
  }
  commitOp(input: GitCommitOpInput) { return this.write(input, 'commit-op', write => commitOp(write, input)) }
  // 只读规划：捕获 git 自动生成的 todo 后立即中止，不留变基现场
  rebasePlan(input: GitRebasePlanRequest): Promise<GitUiResult<GitRebasePlanData>> {
    return this.run(async () => planRebase(await this.context(input.dir), input))
  }
  applyHunk(input: GitApplyHunkInput) { return this.write(input, 'apply-hunk', write => applyHunk(write, input)) }
  applyLines(input: GitApplyLinesInput) { return this.write(input, 'apply-lines', write => applyLines(write, input)) }
  compareRefs(input: GitCompareRefsRequest) { return this.run(async () => compareRefs(await this.context(input.dir), input)) }
  blame(input: GitBlameRequest) { return this.run(async () => getBlame(await this.context(input.dir), input)) }
  mergePreview(input: GitMergePreviewRequest): Promise<GitUiResult<GitMergePreviewData>> {
    return this.run(async () => {
      const { mergePreview } = await import('./merge-preview')
      return mergePreview(await this.context(input.dir), input)
    })
  }
  opLog(repoDir: string): Promise<GitUiResult<GitOpLogData>> {
    return this.run(async () => ({ ok: true, data: { entries: await this.opLogStore.list((await this.readContext(repoDir)).repoDir) } }))
  }

  opUndo(input: GitOpUndoInput): Promise<GitUiResult<GitOpUndoData>> {
    return this.run(async () => {
      // 预读仅为拼撤销摘要（write() 第 4 参在锁外构造）；权威校验与执行全部在 write() 的仓库锁内完成
      const preview = await this.opLogStore.get((await this.readContext(input.dir)).repoDir, input.id).catch(() => undefined)
      let undoEntryRef: GitOpLogEntry | undefined
      let markedRef: GitOpLogEntry | undefined
      const result = await this.write<{ restored: string[]; filesSynced: boolean; note?: string }>(input, 'op-undo', async (undoWrite, ctx) => {
        const entry = await this.opLogStore.get(ctx.repoDir, input.id)
        const run = await runUndoEntry(ctx.git, undoWrite.git, entry, ctx.repoDir)
        if (!run.ok) return { ok: false, code: run.code, error: run.error, ...(run.undoConflicts ? { undoConflicts: run.undoConflicts } : {}) }
        return { ok: true, data: { restored: run.restored, filesSynced: run.filesSynced, ...(run.note ? { note: run.note } : {}) } }
      }, {
        opLog: {
          ...(preview ? { detail: preview.summary } : {}),
          undoes: input.id,
          onEntry: async (undoLog) => {
            undoEntryRef = undoLog
            // 撤销条目已落盘后才标记原条目；重复撤销会被预检（引用已恢复）整体拒绝
            if (undoLog.ok) markedRef = await this.opLogStore.markUndone(input.id, undoLog.ts, undoLog.id)
          }
        }
      })
      if (!result.ok) return result
      if (!undoEntryRef || !markedRef) return { ok: false, code: 'git-failed', error: '撤销已执行但操作日志记录失败，请刷新后查看' }
      return { ok: true, data: { entry: markedRef, undoEntry: undoEntryRef, ...result.data } }
    })
  }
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
            const fetched = await sync(write, { dir: ctx.dir, op: 'fetch', prune: input.prune }, signal, ctx.ownership, this.credentials)
            if (fetched.ok) {
              const refreshed = await listRepos([ctx]).catch(() => null)
              const repo = refreshed?.ok ? refreshed.data[0] : undefined
              this.notifyRepoChanged(ctx.repoDir, 'fetch')
              return {
                repoDir,
                name,
                ok: true,
                summary: fetched.data.summary,
                ...(fetched.data.pruned ? { pruned: fetched.data.pruned } : {}),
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
  // 阶段 4：Restack（只读规划 + 非交互 rebase，经 write() 漏斗；改写历史 → 操作日志先给 HEAD 建快照）
  restackPlan(input: GitRestackPlanRequest): Promise<GitUiResult<GitRestackPlanData>> {
    return this.run(async () => planRestack(await this.context(input.dir), input))
  }
  restack(input: GitRestackInput): Promise<GitUiResult<GitRestackData>> {
    return this.write(input, 'restack', write => restack(write, input), { opLog: { detail: `onto ${input.onto.slice(0, 7)}` } })
  }
  // 阶段 4：工作树管理（add / remove / prune 经 write() 漏斗；reveal / open 不写仓库）
  worktrees(dir: string): Promise<GitUiResult<GitWorktreeListData>> {
    return this.run(async () => listWorktrees(await this.readContext(dir)))
  }
  worktreeOp(input: GitWorktreeOpInput): Promise<GitUiResult<GitWorktreeOpData>> {
    const deps: WorktreeDeps = { showItemInFolder: this.deps.showItemInFolder, openPath: this.deps.openPath }
    if (input.op === 'reveal' || input.op === 'open') {
      return this.run(async () => worktreeReveal(await this.context(input.dir), input, deps))
    }
    const detail = 'path' in input && input.path ? path.basename(input.path) : undefined
    return this.write(input, 'worktree-op', (write, ctx) => worktreeOp(write, ctx, input, deps), detail ? { opLog: { detail } } : undefined)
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
