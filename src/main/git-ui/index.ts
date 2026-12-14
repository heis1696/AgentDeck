import { randomUUID } from 'node:crypto'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitAiCommitMsgInput, GitApplyHunkInput, GitBranchOpInput, GitChangedEvent, GitCommitDetailRequest,
  GitCommitInput, GitCommitOpInput, GitConflictActionInput, GitConflictResolveSideInput,
  GitDiscardInput, GitDispatchAgentInput, GitIgnoreInput, GitLogRequest, GitMergeIntegrationData,
  GitMergeIntegrationInput, GitOutputEntry, GitRevealFileInput, GitStageInput, GitStashOpInput,
  GitSyncInput, GitTagOpInput, GitUiBridge, GitUiDiffRequest, GitUiResult
} from '../../shared/git-ui'
import { isManagedWorktreePath, sharedPathKey } from '../../shared/path-key'
import { dispatchGitAgent, generateCommitMessage, type GitAiDeps } from './ai'
import { commitChanges, conflictAbort, conflictContinue, conflictResolveSide, discardFiles, stageFiles, unstageFiles, type WriteContext } from './commit'
import { getDiff } from './diff'
import { runGitStream } from './exec'
import { detectConflict, guardDirectory, GuardError, requireWritable, type RepoContext } from './guard'
import { getIntegrations, mergeIntegration, type IntegrationDeps } from './integration'
import { withRepoWriteLock } from './lock'
import { GitOutput } from './output'
import { getStatus, listRepos } from './status'
import { sync } from './sync'

export interface GitWorkbenchDeps extends Omit<IntegrationDeps, 'output'> {
  userData: string
  recentDirs: (requested?: string) => readonly string[] | Promise<readonly string[]>
  isWorkspaceBlocked?: (dir: string) => boolean
  openPath: (dir: string) => Promise<string>
  ai: Omit<GitAiDeps, 'git'>
}

export class GitWorkbenchService implements GitUiBridge {
  private readonly ports: IntegrationDeps
  private readonly operations = new Map<string, AbortController>()
  private readonly changed = new Set<(event: GitChangedEvent) => void>()
  private disposed = false

  constructor(private readonly deps: GitWorkbenchDeps) {
    this.ports = { store: deps.store, issueStore: deps.issueStore, runner: deps.runner, output: new GitOutput(deps.userData) }
  }

  onOutput(callback: (entry: GitOutputEntry) => void) { return this.ports.output.subscribe(callback) }
  onChanged(callback: (event: GitChangedEvent) => void) {
    this.changed.add(callback)
    return () => { this.changed.delete(callback) }
  }

  notifyRepoChanged(repoDir: string, reason = 'task-terminal') {
    if (!repoDir || this.disposed) return
    const event = { repoDir, reason, ts: Date.now() }
    for (const listener of this.changed) {
      try { listener(event) } catch {}
    }
  }

  dispose() {
    this.disposed = true
    for (const controller of this.operations.values()) controller.abort()
    this.operations.clear()
    this.changed.clear()
    this.ports.output.dispose()
  }

  async cancelOp(opId: string) {
    const controller = this.operations.get(opId)
    controller?.abort()
    return { ok: !!controller }
  }

  private async run<T>(fn: () => Promise<GitUiResult<T>>): Promise<GitUiResult<T>> {
    try {
      if (this.disposed) throw new GuardError('cancelled', '工作台已关闭')
      return await fn()
    } catch (error) {
      return { ok: false, code: error instanceof GuardError ? error.code : 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
    }
  }

  private operation<T>(opId: string | undefined, fn: (signal: AbortSignal) => Promise<GitUiResult<T>>) {
    return this.run<T>(async () => {
      const id = opId ?? randomUUID()
      if (this.operations.has(id)) throw new GuardError('bad-request', '操作编号已被使用')
      const controller = new AbortController()
      this.operations.set(id, controller)
      try { return await fn(controller.signal) } finally { this.operations.delete(id) }
    })
  }

  private async context(dir: string) {
    const ctx = await guardDirectory(this.ports, dir, await this.deps.recentDirs(dir), undefined, this.deps.isWorkspaceBlocked)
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
        try { contexts.push(await guardDirectory(this.ports, dir, recent, tasks, this.deps.isWorkspaceBlocked)) } catch (error) {
          if (!(error instanceof GuardError && error.code === 'dir-not-allowed')) throw error
        }
      }
      return listRepos(contexts)
    })
  }

  status(dir: string) { return this.run(async () => getStatus(await this.context(dir))) }
  diff(input: GitUiDiffRequest) { return this.run(async () => getDiff(await this.context(input.dir), input)) }
  integrations(dir: string) { return this.run(async () => getIntegrations(this.ports, (await this.context(dir)).repoDir)) }

  mergeIntegration(input: GitMergeIntegrationInput) {
    return this.run(async () => {
      const task = this.ports.store.get(input.taskId)
      const dir = task?.worktree?.repoDir || task?.workdir
      if (!dir) throw new GuardError('not-found', '任务不存在或未绑定仓库')
      const { repoDir } = await this.context(dir)
      const dispatch: Pick<GitMergeIntegrationData, 'dispatchedTaskId' | 'dispatchedTaskTitle' | 'dispatchError'> = {}
      const result = await mergeIntegration(this.ports, input, async () => {
        const current = await this.context(repoDir)
        requireWritable(current)
        if (current.conflictKind) throw new GuardError('conflict', '请先处理当前冲突')
      }, async conflict => {
        try {
          const ctx = await this.context(repoDir)
          requireWritable(ctx)
          const mergeHead = await ctx.git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
          if (!mergeHead.ok || mergeHead.truncated || mergeHead.stdout.trim() !== input.expectedSourceSha.toLowerCase()) {
            throw new Error('MERGE_HEAD 已变化')
          }
          const sent = await dispatchGitAgent(this.ai(ctx), {
            dir: ctx.dir, action: 'resolve-conflict', agentId: input.conflictAgentId,
            relatedTaskId: input.taskId, files: conflict.conflictFiles, conflictKind: 'merge',
            sourceBranch: input.expectedSourceBranch, targetBranch: conflict.targetBranch
          })
          if (!sent.ok) throw new Error(sent.error)
          dispatch.dispatchedTaskId = sent.data.taskId
          dispatch.dispatchedTaskTitle = sent.data.title
        } catch {
          dispatch.dispatchError = '冲突现场已保留，但解冲突任务未创建，可在工作区冲突横幅中重试派发'
        }
      })
      if (result.ok && result.data.keptConflictForAgent) Object.assign(result.data, dispatch)
      this.notifyRepoChanged(repoDir, 'merge-integration')
      return result
    })
  }

  private write<T>(input: { dir: string; expectedHeadSha?: string }, reason: string,
    action: (write: WriteContext, ctx: RepoContext) => Promise<GitUiResult<T>>) {
    return this.run(async () => {
      const initial = await this.context(input.dir)
      requireWritable(initial)
      return withRepoWriteLock(initial.dir, async () => {
        const ctx = await this.context(input.dir)
        requireWritable(ctx)
        if (this.disposed || ctx.gitDir !== initial.gitDir) throw new GuardError('cancelled', '仓库已变化或工作台已关闭')
        if (input.expectedHeadSha !== undefined) {
          const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'])
          if ((!head.ok && head.code !== 1) || head.stdout.trim() !== input.expectedHeadSha.toLowerCase()) {
            throw new GuardError('stale-ref', 'HEAD 已变化，请刷新后重试')
          }
        }
        const write: WriteContext = {
          git: (args, opts) => runGitStream(ctx.dir, args, { ...opts, output: this.ports.output, repoDir: ctx.repoDir }),
          backup: (op, content) => this.ports.output.backup(ctx.repoDir, op, content),
          conflictKind: () => detectConflict(ctx.gitDir)
        }
        try { return await action(write, ctx) } finally { this.notifyRepoChanged(ctx.repoDir, reason) }
      })
    })
  }

  stage(input: GitStageInput) { return this.write(input, 'stage', ctx => stageFiles(ctx, input)) }
  unstage(input: GitStageInput) { return this.write(input, 'unstage', ctx => unstageFiles(ctx, input)) }
  discard(input: GitDiscardInput) { return this.write(input, 'discard', ctx => discardFiles(ctx, input)) }
  commit(input: GitCommitInput) { return this.write(input, 'commit', ctx => commitChanges(ctx, input)) }
  conflictResolveSide(input: GitConflictResolveSideInput) { return this.write(input, 'resolve', ctx => conflictResolveSide(ctx, input)) }
  conflictContinue(input: GitConflictActionInput) { return this.write(input, 'continue', ctx => conflictContinue(ctx, input)) }
  conflictAbort(input: GitConflictActionInput) { return this.write(input, 'abort', ctx => conflictAbort(ctx, input)) }
  sync(input: GitSyncInput) {
    return this.operation(input.opId, signal => this.write(input, input.op, (write, ctx) => {
      if (ctx.conflictKind && input.op === 'pull') throw new GuardError('conflict', '请先处理当前冲突')
      return sync(write, input, signal)
    }))
  }

  private ai(ctx: RepoContext): GitAiDeps {
    return { ...this.deps.ai, git: (_dir, args, opts) => runGitStream(ctx.dir, args, { ...opts, output: this.ports.output, repoDir: ctx.repoDir }) }
  }

  aiCommitMsg(input: GitAiCommitMsgInput) {
    return this.operation(input.opId, async signal => generateCommitMessage(this.ai(await this.context(input.dir)), input, signal))
  }

  dispatchAgent(input: GitDispatchAgentInput) {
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

  async log(_input: GitLogRequest): Promise<GitUiResult<import('../../shared/git-ui').GitLogData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async commitDetail(_input: GitCommitDetailRequest): Promise<GitUiResult<import('../../shared/git-ui').GitCommitDetail>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async refs(_dir: string): Promise<GitUiResult<import('../../shared/git-ui').GitRefsData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async branchOp(_input: GitBranchOpInput): Promise<GitUiResult<import('../../shared/git-ui').GitBranchOpData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async tagOp(_input: GitTagOpInput): Promise<GitUiResult<import('../../shared/git-ui').GitTagOpData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async stashOp(_input: GitStashOpInput): Promise<GitUiResult<import('../../shared/git-ui').GitStashOpData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async commitOp(_input: GitCommitOpInput): Promise<GitUiResult<import('../../shared/git-ui').GitCommitOpData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async applyHunk(_input: GitApplyHunkInput): Promise<GitUiResult<import('../../shared/git-ui').GitApplyHunkData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async ignoreFile(_input: GitIgnoreInput): Promise<GitUiResult<import('../../shared/git-ui').GitIgnoreData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
  async revealFile(_input: GitRevealFileInput): Promise<GitUiResult<import('../../shared/git-ui').GitRevealFileData>> {
    return { ok: false, code: 'unsupported', error: '阶段 2 尚未接入' }
  }
}
