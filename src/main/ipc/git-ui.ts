import { ipcMain } from 'electron'
import path from 'node:path'
import type {
  GitAiCommitMsgInput, GitCommitInput, GitConflictActionInput, GitConflictResolveSideInput,
  GitDiscardInput, GitDispatchAgentInput, GitMergeIntegrationInput, GitStageInput,
  GitSyncInput, GitUiDiffRequest, GitUiResult
} from '../../shared/git-ui'
import { assertKeys, record } from '../ipc-validation'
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
  if (CONTROL.test(parsed) || !path.isAbsolute(parsed)
    || /^(?:\\\\|\/\/)[?.](?:[\\/]|$)/.test(parsed) || parsed.split(/[\\/]/).includes('..')) invalid()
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
const stageFields: Fields<GitStageInput> = { dir: directory, files, expectedHeadSha: optional(headSha) }
const conflictActionFields: Fields<GitConflictActionInput> = { dir: directory, kind: conflictKind }

function diff(value: unknown): GitUiDiffRequest {
  const input = object<GitUiDiffRequest>(value, {
    dir: directory, file,
    scope: oneOf(['unstaged', 'staged', 'untracked', 'commit', 'range'] as const),
    baseRef: optional(ref), targetRef: optional(ref)
  })
  if (input.scope === 'commit') {
    if (input.baseRef === undefined || input.targetRef !== undefined) invalid()
    shortSha(input.baseRef)
  } else if (input.scope === 'range') {
    if (input.baseRef === undefined || input.targetRef === undefined) invalid()
  } else if (input.baseRef !== undefined || input.targetRef !== undefined) invalid()
  return input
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
  handle('git-ui:integrations', directory, (service, input) => service.integrations(input))
  handle('git-ui:merge-integration', (value) => object<GitMergeIntegrationInput>(value, {
    taskId: id, expectedSourceSha: sha, expectedTargetSha: sha,
    expectedSourceBranch: optional(ref), expectedTargetBranch: optional(ref), conflictAgentId: optional(id),
    strategy: optional(oneOf(['abort-on-conflict', 'keep-conflict-for-agent'] as const))
  }), (service, input) => service.mergeIntegration(input))
  handle('git-ui:stage', (value) => object(value, stageFields), (service, input) => service.stage(input))
  handle('git-ui:unstage', (value) => object(value, stageFields), (service, input) => service.unstage(input))
  handle('git-ui:discard', (value) => object<GitDiscardInput>(value, {
    ...stageFields, includeUntracked: optional(boolean), includeStaged: optional(boolean)
  }), (service, input) => service.discard(input))
  handle('git-ui:commit', (value) => object<GitCommitInput>(value, {
    dir: directory, message: content(16 * 1024), amend: optional(boolean), expectedHeadSha: optional(headSha)
  }), (service, input) => service.commit(input))
  handle('git-ui:sync', (value) => object<GitSyncInput>(value, {
    dir: directory, op: oneOf(['fetch', 'pull', 'push'] as const),
    pullMode: optional(oneOf(['ff-only', 'merge', 'rebase'] as const)), setUpstream: optional(boolean), opId: optional(id)
  }), (service, input) => service.sync(input))
  ipcMain.handle('git-ui:cancel-op', async (_event, ...args: unknown[]) => {
    try {
      if (args.length !== 1) invalid()
      const opId = id(args[0])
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
  handle('git-ui:conflict-continue', (value) => object(value, conflictActionFields), (service, input) => service.conflictContinue(input))
  handle('git-ui:conflict-abort', (value) => object(value, conflictActionFields), (service, input) => service.conflictAbort(input))
  handle('git-ui:ai-commit-msg', (value) => object<GitAiCommitMsgInput>(value, {
    dir: directory, agentId: optional(id), hint: optional(content(4096, true)), opId: optional(id)
  }), (service, input) => service.aiCommitMsg(input))
  handle('git-ui:dispatch-agent', (value) => object<GitDispatchAgentInput>(value, {
    dir: directory, action: oneOf(['resolve-conflict', 'review-changes', 'explain-commit', 'split-commits'] as const),
    agentId: optional(id), note: optional(content(8192, true)), files: optional((items) => list(items, file, MAX_FILES, true)),
    conflictKind: optional(conflictKind), sourceBranch: optional(ref), targetBranch: optional(ref),
    commitSha: optional(shortSha), relatedTaskId: optional(id)
  }), (service, input) => service.dispatchAgent(input))
  handle('git-ui:output-list', directory, (service, input) => service.outputList(input))
  handle('git-ui:open-backups-dir', directory, (service, input) => service.openBackupsDir(input))
}
