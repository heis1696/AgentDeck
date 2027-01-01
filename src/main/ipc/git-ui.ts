import { ipcMain } from 'electron'
import path from 'node:path'
import { validDirectoryPath } from '../git-ui/guard'
import { normalizeGitCredentialHost } from '../../shared/git-ui'
import type {
  GitApplyDeliveryInput, GitApplyHunkInput, GitApplyLinesInput, GitBlameRequest, GitBranchOpInput, GitClearStaleLockInput, GitCommitDetailRequest, GitCommitOpInput,
  GitCompareRefsRequest, GitCredentialDeleteInput, GitCredentialSaveInput, GitCredentialSystemLoginInput,
  GitFetchAllInput, GitIgnoreInput,
  GitLogRequest, GitMergePreviewRequest, GitOpUndoInput, GitRebasePlanRequest, GitRebaseStep, GitRevealFileInput, GitRestackInput, GitRestackPlanRequest, GitStashOpInput, GitSyncEphemeralCredential, GitTagOpInput,
  GitAiCommitMsgInput, GitCommitInput, GitConflictActionInput, GitConflictResolveSideInput, GitConflictVersionsRequest,
  GitDiscardInput, GitDismissIntegrationInput, GitDispatchAgentInput, GitMergeIntegrationInput, GitStageInput,
  GitSyncInput, GitUiDiffRequest, GitUiResult, GitWorktreeOpInput
} from '../../shared/git-ui'
import { assertKeys, record } from '../ipc-validation'
import type { DeliveryHistoryInput, DeliveryRestoreInput } from '../../shared/git-ui/types-history'
import type { IpcContext } from './context'

type Validator<T> = (value: unknown) => T
type Fields<T> = { [K in keyof T]-?: Validator<T[K]> }
type Workbench = NonNullable<IpcContext['gitWorkbench']>

const MAX_PATH_LENGTH = 4096
const MAX_FILES = 2000
const MAX_LIST_LENGTH = 1024 * 1024
const CONTROL = /[\x00-\x1f\x7f]/

function invalid(): never {
  throw new Error('无效的 Git 工作台参数')
}

function object<T>(value: unknown, fields: Fields<T>): T {
  const input = record(value, 'Git 工作台参数')
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) invalid()
  if (Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(input, key))) invalid()
  assertKeys(input, Object.keys(fields), 'Git 工作台参数')
  const result: Record<string, unknown> = {}
  for (const [key, validate] of Object.entries(fields) as [string, Validator<unknown>][]) {
    const parsed = validate(input[key])
    if (parsed !== undefined) result[key] = parsed
  }
  return result as T
}

function optional<T>(validate: Validator<T>): Validator<T | undefined> {
  return (value) => value === undefined ? undefined : validate(value)
}

function text(value: unknown, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()) || value.includes('\0')) invalid()
  return value
}

function id(value: unknown): string {
  const parsed = text(value, 128)
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(parsed) || parsed.includes('..')) invalid()
  return parsed
}

function directory(value: unknown): string {
  const parsed = text(value, MAX_PATH_LENGTH)
  if (!validDirectoryPath(parsed)) invalid()
  return parsed
}

function file(value: unknown): string {
  const parsed = text(value, MAX_PATH_LENGTH)
  if (CONTROL.test(parsed) || parsed.startsWith('-') || /[\\:*?[\]]/.test(parsed)
    || path.posix.isAbsolute(parsed) || path.win32.isAbsolute(parsed)) invalid()
  const parts = parsed.split('/')
  if (parts.at(-1) === '') parts.pop()
  if (!parts.length || /^\.agentdeck-(worktrees|reports)$/i.test(parts[0]) || parts.some((part) => !part || part === '.' || part === '..'
    || part.replace(/[. ]+$/, '').toLowerCase() === '.git'
    || (process.platform === 'win32' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) invalid()
  return parsed
}

function list<T>(value: unknown, validate: Validator<T>, max: number, allowEmpty: boolean): T[] {
  if (!Array.isArray(value) || value.length > max || (!allowEmpty && value.length === 0)) invalid()
  if (Object.getPrototypeOf(value) !== Array.prototype) invalid()
  if (Reflect.ownKeys(value).some((key) => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) invalid()
  const result: T[] = []
  let total = 0
  for (const item of value) {
    const parsed = validate(item)
    if (typeof parsed === 'string') total += parsed.length
    if (total > MAX_LIST_LENGTH) invalid()
    result.push(parsed)
  }
  return result
}

function files(value: unknown): string[] {
  return list(value, file, MAX_FILES, false)
}

function sha(value: unknown): string {
  const parsed = text(value, 64)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(parsed)) invalid()
  return parsed
}

function headSha(value: unknown): string {
  return value === '' ? '' : sha(value)
}

function shortSha(value: unknown): string {
  const parsed = text(value, 64)
  if (!/^[a-f0-9]{7,64}$/i.test(parsed)) invalid()
  return parsed
}

function ref(value: unknown): string {
  const parsed = text(value, 1024)
  const parts = parsed.split('/')
  if (parsed.startsWith('-') || parsed === '@' || parsed.includes('..') || parsed.includes('@{')
    || /[\x00-\x20\x7f~^:?*\[\\]/.test(parsed) || parts.some((part) => !part || part.startsWith('.') || part.endsWith('.') || part.toLowerCase().endsWith('.lock'))) invalid()
  return parsed
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid()
  return value
}

function oneOf<T extends string>(values: readonly T[]): Validator<T> {
  return (value) => {
    if (typeof value !== 'string' || !values.includes(value as T)) invalid()
    return value as T
  }
}

function content(max: number, allowEmpty = false): Validator<string> {
  return (value) => {
    const parsed = text(value, max, allowEmpty)
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(parsed)) invalid()
    return parsed
  }
}

const conflictKind = oneOf(['merge', 'rebase', 'cherry-pick', 'revert'] as const)
const branchRefKind = oneOf(['local', 'remote'] as const)
const compareMode = oneOf(['three-dot', 'two-dot'] as const)
const previewMode = oneOf(['merge', 'rebase'] as const)
/** 冲突预检的来源：完整提交 SHA 或分支名 */
function sourceRef(value: unknown): string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? sha(value) : ref(value)
}
function rebaseStep(value: unknown): GitRebaseStep {
  const step = object<GitRebaseStep>(value, {
    sha, action: oneOf(['pick', 'squash', 'fixup', 'reword', 'drop'] as const), message: optional(content(16 * 1024))
  })
  // 改写说明只在 reword 时出现，且不能为空
  if (step.action === 'reword' ? !step.message?.trim() : step.message !== undefined) invalid()
  return step
}
const credentialMode = oneOf(['pat', 'password', 'system'] as const)
const credentialSecretMode = oneOf(['pat', 'password'] as const)
const credentialProvider = oneOf(['gitlab', 'github', 'gitea', 'gitee', 'bitbucket', 'azure', 'generic'] as const)
function branchOrEmpty(value: unknown): string {
  return value === '' ? '' : ref(value)
}
function sha256(value: unknown): string {
  const parsed = text(value, 64)
  if (!/^[a-f0-9]{64}$/i.test(parsed)) invalid()
  return parsed
}
/** 交付历史版本摘要：主进程签发的 64 位小写十六进制，拒大写、短摘要与任意 ref */
function historyVersion(value: unknown): string {
  const parsed = text(value, 64)
  if (!/^[0-9a-f]{64}$/.test(parsed)) invalid()
  return parsed
}
/** 破坏性确认只认字面 true（false / 'true' / 1 一律拒绝） */
function literalTrue(value: unknown): true {
  if (value !== true) invalid()
  return true
}
/** 历史整理的 versions：1 到 100 项，逐项 64 位小写 hex，无重复 */
function historyVersions(value: unknown): string[] {
  const parsed = list(value, historyVersion, 100, false)
  if (new Set(parsed).size !== parsed.length) invalid()
  return parsed
}
function organizeHistoryInput(value: unknown): DeliveryHistoryInput {
  return object<DeliveryHistoryInput>(value, {
    dir: directory, expectedHeadSha: sha, expectedBranch: ref, confirmed: literalTrue, versions: historyVersions
  })
}
function restoreHistoryInput(value: unknown): DeliveryRestoreInput {
  return object<DeliveryRestoreInput>(value, { dir: directory, taskId: id, version: historyVersion, confirmed: literalTrue })
}
const writeFields = { dir: directory, expectedHeadSha: optional(headSha), expectedBranch: optional(branchOrEmpty) }
const stageFields: Fields<GitStageInput> = { ...writeFields, files, resolving: optional(boolean), allowConflictMarkers: optional(boolean) }
const unstageFields = { ...writeFields, files }
const conflictActionFields: Fields<GitConflictActionInput> = { dir: directory, kind: conflictKind, allowConflictMarkers: optional(boolean), skipEmpty: optional(boolean) }

function diff(value: unknown): GitUiDiffRequest {
  const input = object<GitUiDiffRequest>(value, {
    dir: directory, file,
    scope: oneOf(['unstaged', 'staged', 'untracked', 'commit', 'range'] as const),
    baseRef: optional(ref), targetRef: optional(ref),
    compareMode: optional(compareMode),
    contextLines: optional(integer(0, 100000)), ignoreWhitespace: optional(boolean), detectRenames: optional(boolean)
  })
  if (input.scope === 'commit') {
    if (input.baseRef === undefined || input.targetRef !== undefined || input.compareMode !== undefined) invalid()
    shortSha(input.baseRef)
  } else if (input.scope === 'range') {
    if (input.baseRef === undefined || input.targetRef === undefined) invalid()
  } else if (input.baseRef !== undefined || input.targetRef !== undefined || input.compareMode !== undefined) invalid()
  return input
}

function integer(min: number, max = Number.MAX_SAFE_INTEGER): Validator<number> {
  return value => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid()
    return value
  }
}

function line(value: unknown): string {
  const parsed = text(value, MAX_PATH_LENGTH)
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(parsed)) invalid()
  return parsed
}

/** 提交日期上下界：ISO 日期或完整时间戳（git --since / --until 接受的形式，不含相对时间） */
function isoDate(value: unknown): string {
  const parsed = text(value, 64)
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(parsed)) invalid()
  return parsed
}

function credentialHost(value: unknown): string {
  const parsed = text(value, 2048)
  const normalized = normalizeGitCredentialHost(parsed)
  if (!normalized) invalid()
  return normalized
}

function credentialField(max: number): Validator<string> {
  return (value) => {
    const parsed = text(value, max)
    // 禁止控制字符与换行符，防止 git credential 协议键值对注入
    if (/[\x00-\x1f\x7f]/.test(parsed)) invalid()
    return parsed
  }
}

function credentialOptionalField(max: number): Validator<string> {
  return (value) => {
    const parsed = text(value, max, true)
    if (/[\x00-\x1f\x7f]/.test(parsed)) invalid()
    return parsed
  }
}

function ephemeralCredential(value: unknown): GitSyncEphemeralCredential {
  const input = object<GitSyncEphemeralCredential>(value, {
    username: credentialOptionalField(512),
    secret: credentialField(4096),
    mode: optional(credentialSecretMode),
    provider: optional(credentialProvider)
  })
  if (input.mode !== 'pat' && !input.username.trim()) invalid()
  return input
}

function credentialSaveInput(value: unknown): GitCredentialSaveInput {
  const input = object<GitCredentialSaveInput>(value, {
    host: credentialHost,
    username: optional(credentialOptionalField(512)),
    secret: optional(credentialOptionalField(4096)),
    mode: optional(credentialMode),
    provider: optional(credentialProvider)
  })
  if (input.mode === 'system') {
    if (input.secret && input.secret.trim()) invalid()
  } else if (input.mode === 'pat') {
    if (!input.secret || !input.secret.trim()) invalid()
  } else {
    if (!input.username || !input.username.trim() || !input.secret || !input.secret.trim()) invalid()
  }
  return input
}

function variants<T extends { op: string }>(schemas: {
  [K in T['op']]: Fields<Omit<Extract<T, { op: K }>, 'op'>>
}): Validator<T> {
  return value => {
    const op = record(value, 'Git 操作').op
    if (typeof op !== 'string' || !Object.hasOwn(schemas, op)) invalid()
    return object<T>(value, { ...schemas[op as T['op']], op: oneOf([op]) } as unknown as Fields<T>)
  }
}

const branchFields = { ...writeFields, name: ref }
const commitFields = { ...writeFields, commitSha: shortSha }
function stashRef(value: unknown): string {
  const parsed = text(value, 32)
  if (!/^stash@\{\d+\}$/.test(parsed)) invalid()
  return parsed
}

function hunk(value: unknown): GitApplyHunkInput {
  const input = object<GitApplyHunkInput>(value, {
    ...writeFields, file, hunkIndex: integer(0), scope: oneOf(['staged', 'unstaged'] as const),
    action: oneOf(['stage', 'unstage', 'discard'] as const), expectedHunkHeader: optional(line),
    expectedHunkHash: sha256
  })
  if ((input.scope === 'staged') !== (input.action === 'unstage')) invalid()
  if (input.expectedHunkHeader !== undefined && !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(input.expectedHunkHeader)) invalid()
  return input
}

function applyLinesInput(value: unknown): GitApplyLinesInput {
  const input = object<GitApplyLinesInput>(value, {
    ...writeFields, file, hunkIndex: integer(0), scope: oneOf(['staged', 'unstaged'] as const),
    action: oneOf(['stage', 'unstage', 'discard'] as const),
    lineIndices: items => list(items, integer(0, 100000), MAX_FILES, false),
    expectedHunkHeader: optional(line),
    expectedHunkHash: sha256
  })
  if ((input.scope === 'staged') !== (input.action === 'unstage')) invalid()
  if (input.expectedHunkHeader !== undefined && !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(input.expectedHunkHeader)) invalid()
  return input
}

function dismissIntegrationInput(value: unknown): GitDismissIntegrationInput {
  const input = object<GitDismissIntegrationInput>(value, {
    ...writeFields,
    taskId: optional(id),
    branch: optional(ref),
    worktreePath: optional(directory),
    cleanup: optional(boolean),
    note: optional(content(2048, true))
  })
  if (!input.taskId && !input.branch && !input.worktreePath) invalid()
  return input
}

/** 工作树管理：add 时 newBranch（新建）与 branch（检出已有）互斥；reveal / open 不带写入校验字段 */
function worktreeOpInput(value: unknown): GitWorktreeOpInput {
  const op = record(value, 'Git 操作').op
  if (typeof op !== 'string' || !['add', 'remove', 'prune', 'reveal', 'open'].includes(op)) invalid()
  const dir = directory
  if (op === 'add') {
    const input = object<Extract<GitWorktreeOpInput, { op: 'add' }>>(value, {
      dir, op: oneOf(['add'] as const), path: directory, newBranch: optional(ref), branch: optional(ref), startPoint: optional(ref), expectedHeadSha: optional(headSha)
    })
    if (input.newBranch !== undefined && input.branch !== undefined) invalid()
    return input
  }
  if (op === 'remove') return object<Extract<GitWorktreeOpInput, { op: 'remove' }>>(value, {
    dir, op: oneOf(['remove'] as const), path: directory, force: optional(boolean), expectedHeadSha: optional(headSha)
  })
  if (op === 'prune') return object<Extract<GitWorktreeOpInput, { op: 'prune' }>>(value, {
    dir, op: oneOf(['prune'] as const), expectedHeadSha: optional(headSha)
  })
  return object<Extract<GitWorktreeOpInput, { op: 'reveal' | 'open' }>>(value, {
    dir, op: oneOf([op] as ['reveal']), path: directory
  } as Fields<Extract<GitWorktreeOpInput, { op: 'reveal' | 'open' }>>)
}

export function registerGitUiIpc(ctx: IpcContext): void {
  function handle<T>(channel: string, validate: Validator<T>, call: (service: Workbench, input: T) => Promise<GitUiResult<unknown>>): void {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
      let input: T
      try {
        if (args.length !== 1) invalid()
        input = validate(args[0])
      } catch {
        return { ok: false, code: 'bad-request', error: '无效的 Git 工作台参数' }
      }
      try {
        const service = ctx.gitWorkbench
        if (!service) return { ok: false, code: 'unsupported', error: 'Git 工作台服务不可用' }
        return await call(service, input)
      } catch {
        return { ok: false, code: 'git-failed', error: 'Git 工作台操作失败' }
      }
    })
  }

  handle('git-ui:repos', (value) => list(value, directory, 200, true), (service, input) => service.repos(input))
  handle('git-ui:status', directory, (service, input) => service.status(input))
  handle('git-ui:diff', diff, (service, input) => service.diff(input))
  handle('git-ui:integrations', value => typeof value === 'string'
    ? { repoDir: directory(value), mode: undefined }
    : object<{ repoDir: string; mode: 'summary' }>(value, { repoDir: directory, mode: oneOf(['summary'] as const) }),
  (service, input) => service.integrations(input.repoDir, input.mode))
  handle('git-ui:merge-integration', (value) => object<GitMergeIntegrationInput>(value, {
    taskId: id, expectedSourceSha: sha, expectedTargetSha: sha,
    expectedSourceBranch: optional(ref), expectedTargetBranch: optional(ref), conflictAgentId: optional(id),
    strategy: optional(oneOf(['abort-on-conflict', 'keep-conflict-for-agent'] as const))
  }), (service, input) => service.mergeIntegration(input))
  handle('git-ui:dismiss-integration', dismissIntegrationInput, (service, input) => service.dismissIntegration
    ? service.dismissIntegration(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '集成分支弃用服务不可用' }))
  handle('git-ui:apply-delivery', value => object<GitApplyDeliveryInput>(value, {
    ...writeFields, taskId: id, branch: optional(ref), worktreePath: optional(directory), files,
    mode: oneOf(['merge', 'theirs'] as const), expectedBaseSha: sha, expectedSnapshotSha: sha
  }), (service, input) => service.applyDelivery
    ? service.applyDelivery(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '交付合入服务不可用' }))
  handle('git-ui:stage', (value) => object(value, stageFields), (service, input) => service.stage(input))
  handle('git-ui:unstage', (value) => object<GitStageInput>(value, { ...unstageFields, resolving: optional(boolean), allowConflictMarkers: optional(boolean) }), (service, input) => service.unstage(input))
  handle('git-ui:discard', (value) => object<GitDiscardInput>(value, {
    ...unstageFields, includeUntracked: optional(boolean), includeStaged: optional(boolean)
  }), (service, input) => service.discard(input))
  handle('git-ui:commit', (value) => object<GitCommitInput>(value, {
    ...writeFields, message: content(16 * 1024), amend: optional(boolean), expectedMergeHeadSha: optional(sha),
    expectedStagedToken: optional(sha256), allowConflictMarkers: optional(boolean)
  }), (service, input) => service.commit(input))
  handle('git-ui:sync', (value) => object<GitSyncInput>(value, {
    ...writeFields, op: oneOf(['fetch', 'pull', 'push'] as const),
    previewPush: optional(boolean), pushToken: optional(id),
    pullMode: optional(oneOf(['ff-only', 'merge', 'manual-merge', 'rebase'] as const)), setUpstream: optional(boolean), opId: optional(id),
    allowInteractiveAuth: optional(boolean),
    resetSystemCredential: optional(boolean),
    authProviderHint: optional(credentialProvider),
    ephemeralCredential: optional(ephemeralCredential),
    saveCredentialOnSuccess: optional(boolean),
    forceWithLease: optional(boolean),
    prune: optional(boolean)
  }), (service, input) => service.sync(input))
  ipcMain.handle('git-ui:cancel-op', async (_event, ...args: unknown[]) => {
    let opId: string
    try {
      if (args.length !== 1) invalid()
      opId = id(args[0])
    } catch {
      return { ok: false, code: 'bad-request', error: '无效的操作编号' }
    }
    try {
      const service = ctx.gitWorkbench
      if (!service) return { ok: false }
      return await service.cancelOp(opId)
    } catch {
      return { ok: false }
    }
  })
  handle('git-ui:conflict-resolve-side', (value) => object<GitConflictResolveSideInput>(value, {
    dir: directory, file, side: oneOf(['ours', 'theirs'] as const), markResolved: optional(boolean)
  }), (service, input) => service.conflictResolveSide(input))
  handle('git-ui:conflict-versions', value => object<GitConflictVersionsRequest>(value, { dir: directory, file }), (service, input) => service.conflictVersions(input))
  handle('git-ui:conflict-continue', (value) => object(value, conflictActionFields), (service, input) => service.conflictContinue(input))
  handle('git-ui:conflict-abort', (value) => object(value, conflictActionFields), (service, input) => service.conflictAbort(input))
  handle('git-ui:ai-commit-msg', (value) => object<GitAiCommitMsgInput>(value, {
    dir: directory, agentId: optional(id), hint: optional(content(4096, true)), opId: optional(id)
  }), (service, input) => service.aiCommitMsg(input))
  handle('git-ui:dispatch-agent', (value) => object<GitDispatchAgentInput>(value, {
    dir: directory, action: oneOf(['resolve-conflict', 'review-changes', 'explain-commit', 'split-commits', 'summarize-compare', 'integrate-delivery'] as const),
    agentId: optional(id), note: optional(content(8192, true)), files: optional((items) => list(items, file, MAX_FILES, true)),
    conflictKind: optional(conflictKind), sourceBranch: optional(ref), targetBranch: optional(ref),
    commitSha: optional(shortSha), compareMode: optional(compareMode), relatedTaskId: optional(id),
    deliveryBaseSha: optional(sha), deliverySnapshotSha: optional(sha)
  }), (service, input) => service.dispatchAgent(input))
  handle('git-ui:output-list', directory, (service, input) => service.outputList(input))
  handle('git-ui:open-backups-dir', directory, (service, input) => service.openBackupsDir(input))
  handle('git-ui:log', value => object<GitLogRequest>(value, {
    dir: directory, limit: optional(integer(1, 500)), skip: optional(integer(0)),
    scope: optional(ref), snapshotTips: optional(items => list(items, sha, 500, true)),
    author: optional(line), query: optional(line), path: optional(file), follow: optional(boolean),
    searchMode: optional(oneOf(['message', 'content'] as const)), regex: optional(boolean), caseSensitive: optional(boolean),
    since: optional(isoDate), until: optional(isoDate), committer: optional(line)
  }), (service, input) => service.log(input))
  handle('git-ui:commit-detail', value => object<GitCommitDetailRequest>(value, {
    dir: directory, commitSha: shortSha
  }), (service, input) => service.commitDetail(input))
  handle('git-ui:refs', directory, (service, input) => service.refs(input))
  handle('git-ui:branch-op', variants<GitBranchOpInput>({
    create: { ...branchFields, startPoint: optional(ref), checkout: optional(boolean) },
    checkout: { ...branchFields, createLocal: optional(ref) },
    rename: { ...branchFields, newName: ref },
    delete: { ...branchFields, force: optional(boolean) },
    merge: { ...branchFields, refKind: optional(branchRefKind), noFf: optional(boolean), ffOnly: optional(boolean), expectedSourceSha: sha },
    rebase: { ...branchFields, refKind: optional(branchRefKind), expectedSourceSha: optional(sha) }
  }), (service, input) => service.branchOp(input))
  handle('git-ui:tag-op', variants<GitTagOpInput>({
    create: { ...branchFields, target: optional(ref), message: optional(content(16 * 1024)) },
    delete: branchFields
  }), (service, input) => service.tagOp(input))
  handle('git-ui:stash-op', variants<GitStashOpInput>({
    save: { ...writeFields, message: optional(content(16 * 1024)), includeUntracked: optional(boolean), files: optional(files) },
    apply: { ...writeFields, ref: stashRef, expectedSha: sha },
    pop: { ...writeFields, ref: stashRef, expectedSha: sha },
    drop: { ...writeFields, ref: stashRef, expectedSha: sha },
    'show-diff': { dir: directory, ref: stashRef, expectedSha: optional(sha) }
  }), (service, input) => service.stashOp(input))
  handle('git-ui:commit-op', variants<GitCommitOpInput>({
    checkout: commitFields,
    'checkout-file': { ...commitFields, file },
    'cherry-pick': { ...commitFields, mainline: optional(integer(1, 32)) },
    revert: { ...commitFields, mainline: optional(integer(1, 32)) },
    reset: { ...commitFields, resetMode: oneOf(['soft', 'mixed', 'hard'] as const), allowOverwriteUntracked: optional(boolean), overwriteToken: optional(sha256) },
    fixup: commitFields,
    'rebase-interactive': {
      dir: directory, onto: sha, steps: items => list(items, rebaseStep, MAX_FILES, false),
      updateRefs: optional(boolean), expectedHeadSha: sha, expectedBranch: optional(branchOrEmpty)
    }
  }), (service, input) => service.commitOp(input))
  handle('git-ui:rebase-plan', value => object<GitRebasePlanRequest>(value, { dir: directory, onto: sha }),
    (service, input) => service.rebasePlan(input))
  handle('git-ui:merge-preview', value => object<GitMergePreviewRequest>(value, {
    dir: directory, source: sourceRef, refKind: optional(branchRefKind), mode: optional(previewMode)
  }), (service, input) => service.mergePreview(input))
  handle('git-ui:op-log', directory, (service, input) => service.opLog
    ? service.opLog(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '操作日志服务不可用' }))
  handle('git-ui:op-undo', value => object<GitOpUndoInput>(value, { dir: directory, id }),
    (service, input) => service.opUndo
      ? service.opUndo(input)
      : Promise.resolve({ ok: false, code: 'unsupported', error: '操作撤销服务不可用' }))
  handle('git-ui:restack-plan', value => object<GitRestackPlanRequest>(value, { dir: directory, onto: sha, from: optional(sha) }),
    (service, input) => service.restackPlan
      ? service.restackPlan(input)
      : Promise.resolve({ ok: false, code: 'unsupported', error: 'Restack 规划服务不可用' }))
  handle('git-ui:restack', value => object<GitRestackInput>(value, {
    dir: directory, onto: sha, from: optional(sha), updateRefs: optional(boolean), expectedHeadSha: sha, expectedBranch: optional(branchOrEmpty)
  }), (service, input) => service.restack
    ? service.restack(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: 'Restack 服务不可用' }))
  handle('git-ui:worktrees', directory, (service, input) => service.worktrees
    ? service.worktrees(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '工作树列表服务不可用' }))
  handle('git-ui:worktree-op', worktreeOpInput, (service, input) => service.worktreeOp
    ? service.worktreeOp(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '工作树管理服务不可用' }))
  handle('git-ui:apply-hunk', hunk, (service, input) => service.applyHunk(input))
  handle('git-ui:apply-lines', applyLinesInput, (service, input) => service.applyLines
    ? service.applyLines(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '行级操作服务不可用' }))
  handle('git-ui:compare-refs', value => object<GitCompareRefsRequest>(value, {
    dir: directory, baseRef: ref, targetRef: ref, mode: optional(compareMode)
  }), (service, input) => service.compareRefs
    ? service.compareRefs(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '对比服务不可用' }))
  handle('git-ui:blame', value => object<GitBlameRequest>(value, {
    dir: directory, file, ref: optional(ref), ignoreWhitespace: optional(boolean), maxLines: optional(integer(1, 5000))
  }), (service, input) => service.blame
    ? service.blame(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: 'Blame 追溯服务不可用' }))
  handle('git-ui:fetch-all', value => object<GitFetchAllInput>(value, {
    dirs: items => list(items, directory, 200, true),
    concurrency: optional(integer(1, 5)),
    opId: optional(id),
    prune: optional(boolean)
  }), (service, input) => service.fetchAll
    ? service.fetchAll(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '批量更新服务不可用' }))
  handle('git-ui:ignore-file', value => object<GitIgnoreInput>(value, {
    dir: directory, patterns: items => list(items, line, MAX_FILES, false)
  }), (service, input) => service.ignoreFile(input))
  handle('git-ui:reveal-file', value => object<GitRevealFileInput>(value, {
    dir: directory, file, open: optional(boolean)
  }), (service, input) => service.revealFile(input))
  ipcMain.handle('git-ui:credential-list', async (_event, ...args: unknown[]) => {
    if (args.length !== 0) return { ok: false, code: 'bad-request', error: '无效的 Git 工作台参数' }
    try {
      const service = ctx.gitWorkbench
      if (!service?.credentialList) return { ok: false, code: 'unsupported', error: 'Git 工作台服务不可用' }
      return await service.credentialList()
    } catch {
      return { ok: false, code: 'git-failed', error: 'Git 工作台操作失败' }
    }
  })
  handle('git-ui:credential-save', credentialSaveInput, (service, input) => service.credentialSave
    ? service.credentialSave(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: 'Git 凭据库服务不可用' }))
  handle('git-ui:credential-delete', value => object<GitCredentialDeleteInput>(value, {
    id
  }), (service, input) => service.credentialDelete
    ? service.credentialDelete(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: 'Git 凭据库服务不可用' }))
  handle('git-ui:credential-system-login', value => object<GitCredentialSystemLoginInput>(value, {
    host: credentialHost,
    dir: optional(directory),
    provider: optional(credentialProvider),
    resetExisting: optional(boolean),
    opId: optional(id)
  }), (service, input) => service.credentialSystemLogin
    ? service.credentialSystemLogin(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: 'Git 系统凭据交互登录服务不可用' }))
  handle('git-ui:clear-stale-lock', value => object<GitClearStaleLockInput>(value, writeFields),
    (service, input) => service.clearStaleLock
      ? service.clearStaleLock(input)
      : Promise.resolve({ ok: false, code: 'unsupported', error: '清理死锁服务不可用' }))
  handle('git-ui:preview-delivery-history', directory, (service, input) => service.previewDeliveryHistory
    ? service.previewDeliveryHistory(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '交付历史预览服务不可用' }))
  handle('git-ui:organize-delivery-history', organizeHistoryInput, (service, input) => service.organizeDeliveryHistory
    ? service.organizeDeliveryHistory(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '交付历史整理服务不可用' }))
  handle('git-ui:restore-delivery-archive', restoreHistoryInput, (service, input) => service.restoreDeliveryArchive
    ? service.restoreDeliveryArchive(input)
    : Promise.resolve({ ok: false, code: 'unsupported', error: '交付归档恢复服务不可用' }))
}
