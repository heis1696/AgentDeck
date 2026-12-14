import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  GIT_AGENT_ID,
  sanitizeGitOutput,
  type GitAiCommitMsgData,
  type GitAiCommitMsgInput,
  type GitConflictKind,
  type GitDispatchAgentData,
  type GitDispatchAgentInput,
  type GitUiErrorCode,
  type GitUiResult
} from '../../shared/git-ui'
import { isSystemAgent } from '../../shared/triage'
import type { Task } from '../../shared/types'
import type { AgentBackend, BackendSession, BackendTurnResult } from '../backends/types'
import { chatCompletion } from '../llm-client'
import type { ApiPreset } from '../presets'
import { buildGitCommitMessages, buildGitTaskPrompt, quoteGitPromptData } from '../prompts/git'
import type { TaskCreateInput } from '../task-service'

export interface GitAiAgent {
  id: string
  name: string
  backend: string
  presetId?: string
  model?: string
}

export interface GitAiDeps {
  git: (dir: string, args: string[], opts?: { maxBytes?: number; signal?: AbortSignal }) => Promise<{
    ok: boolean
    stdout: string
    stderr: string
    truncated: boolean
    cancelled: boolean
  }>
  agents: readonly GitAiAgent[]
  presets: readonly ApiPreset[]
  readOnlyBackends?: ReadonlyMap<string, { backend: Pick<AgentBackend, 'start'>; guaranteesReadOnly: true }>
  defaultTaskAgentId?: string
  createTask: (input: TaskCreateInput) => Task | Promise<Task>
  enqueueTask: (task: Task) => void | Promise<void>
  cliTimeoutMs?: number
}

const DIFF_BUDGET = 16 * 1024
const HISTORY_BUDGET = 8 * 1024
const LIST_BUDGET = 4 * 1024 * 1024
const CLI_TIMEOUT_MS = 30_000
const READ_ARGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false']
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const DIFF_PATHS = [
  ':(top,glob)**',
  ...[
    '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml',
    '**/bun.lock', '**/bun.lockb', '**/Cargo.lock', '**/Gemfile.lock', '**/composer.lock',
    '**/poetry.lock', '**/Pipfile.lock', '**/gradle.lockfile', '**/go.sum',
    '**/dist/**', '**/build/**', '**/coverage/**', '**/generated/**', '**/.next/**',
    '**/.nuxt/**', '**/node_modules/**', '**/*.min.js', '**/*.min.css', '**/*.map'
  ].map((pattern) => `:(top,exclude,glob)${pattern}`)
]

class GitAiError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string) {
    super(message)
  }
}

function failure(error: unknown): GitUiResult<never> {
  if (error instanceof GitAiError) {
    return { ok: false, code: error.code, error: sanitizeGitOutput(error.message), ...(error.code === 'cancelled' ? { cancelled: true } : {}) }
  }
  return { ok: false, code: 'ai-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
}

function limitBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

function quoted(text: string, maxBytes = HISTORY_BUDGET): string {
  return text ? limitBytes(quoteGitPromptData(text), maxBytes).text : ''
}

async function readGit(deps: GitAiDeps, dir: string, args: string[], maxBytes: number, signal?: AbortSignal, allowFailure = false) {
  if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  const result = await deps.git(dir, [...READ_ARGS, ...args], { maxBytes, signal })
  if (result.cancelled || signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  if (!result.ok && !allowFailure) throw new GitAiError('git-failed', `读取 Git 信息失败：${result.stderr || args[0]}`)
  return result
}

async function recentHistory(deps: GitAiDeps, dir: string, signal?: AbortSignal): Promise<string> {
  const log = await readGit(deps, dir, ['log', '-5', '--oneline', '--no-color'], HISTORY_BUDGET, signal, true)
  if (log.ok) return log.stdout
  const head = await readGit(deps, dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], 256, signal, true)
  if (!head.ok) return ''
  throw new GitAiError('git-failed', `读取最近提交失败：${log.stderr || 'git log 失败'}`)
}

function normalizedMessage(text: string): string {
  return text.trim().replace(/^```(?:text|plaintext)?\s*\n([\s\S]*?)\n```\s*$/i, '$1').trim()
}

function abandon(action: () => void | Promise<unknown>): void {
  try { Promise.resolve(action()).catch(() => {}) } catch {}
}

async function runReadOnlyBackend(deps: GitAiDeps, agent: GitAiAgent, prompt: string, signal?: AbortSignal): Promise<string> {
  const entry = deps.readOnlyBackends?.get(agent.backend)
  if (!entry || entry.guaranteesReadOnly !== true) {
    throw new GitAiError('unsupported', `平台 ${agent.backend} 未提供可强制只读的后端；请绑定 API 预设`)
  }
  if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  const timeoutMs = Number.isFinite(deps.cliTimeoutMs) ? Math.max(1, Math.min(CLI_TIMEOUT_MS, deps.cliTimeoutMs!)) : CLI_TIMEOUT_MS
  let session: BackendSession | undefined
  let stopLaunch: (() => void | Promise<unknown>) | undefined
  let stopped = false
  let completeTurn: (result: BackendTurnResult) => void = () => {}
  const firstTurn = new Promise<BackendTurnResult>((resolve) => { completeTurn = resolve })
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GitAiError('timeout', 'Git 助手只读推理超时')), timeoutMs)
    if (signal) {
      onAbort = () => reject(new GitAiError('cancelled', '操作已取消'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  const run = Promise.resolve().then(async () => {
    if (stopped || signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const started = await entry.backend.start({
      prompt,
      workdir: os.tmpdir(),
      mode: 'plan',
      thinking: 'off',
      ...(agent.model?.trim() ? { model: agent.model.trim() } : {}),
      events: {
        onEvent: () => {},
        onPermission: async () => ({ decision: 'deny' }),
        onTurnEnd: completeTurn,
        onLaunch: (handle) => {
          stopLaunch = handle.stop
          if (stopped) abandon(handle.stop)
        }
      }
    })
    session = started
    if (stopped) {
      abandon(() => started.stop())
      abandon(() => started.close())
      throw new GitAiError('cancelled', '操作已取消')
    }
    return firstTurn
  })
  try {
    const result = await Promise.race([run, guard])
    if (!result.ok) throw new GitAiError('ai-failed', `Git 助手推理失败：${result.error || '后端回合失败'}`)
    return result.response
  } catch (error) {
    stopped = true
    if (stopLaunch) abandon(stopLaunch)
    if (session) abandon(() => session!.stop())
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    if (session) abandon(() => session!.close())
  }
}

export async function generateCommitMessage(deps: GitAiDeps, input: GitAiCommitMsgInput, signal?: AbortSignal): Promise<GitUiResult<GitAiCommitMsgData>> {
  const startedAt = Date.now()
  try {
    if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const agent = input.agentId
      ? deps.agents.find((candidate) => candidate.id === input.agentId)
      : deps.agents.find((candidate) => candidate.id === GIT_AGENT_ID) ?? { id: GIT_AGENT_ID, name: 'Git 助手', backend: 'zcode' }
    if (!agent) throw new GitAiError('not-found', '指定的 Git 助手不存在')
    const staged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--cached', '--stat'], DIFF_BUDGET, signal)
    const usedFallbackUnstaged = !staged.stdout.trim() && !staged.truncated
    const stat = usedFallbackUnstaged
      ? await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--stat'], DIFF_BUDGET, signal)
      : staged
    if (!stat.stdout.trim() && !stat.truncated) throw new GitAiError('bad-request', '没有可用于生成提交信息的已暂存或未暂存改动')
    const quotedStat = limitBytes(quoteGitPromptData(stat.stdout), DIFF_BUDGET)
    const remaining = DIFF_BUDGET - Buffer.byteLength(quotedStat.text, 'utf8')
    const diff = remaining > 0
      ? await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, ...(usedFallbackUnstaged ? [] : ['--cached']), '--', ...DIFF_PATHS], DIFF_BUDGET, signal)
      : { stdout: '', truncated: true }
    const quotedDiff = diff.stdout ? limitBytes(quoteGitPromptData(diff.stdout), remaining) : { text: '', truncated: false }
    const history = await recentHistory(deps, input.dir, signal)
    const messages = buildGitCommitMessages({
      quotedStat: quotedStat.text,
      quotedDiff: quotedDiff.text,
      quotedHistory: quoted(history),
      ...(input.hint?.trim() ? { quotedHint: quoted(input.hint.trim(), 2048) } : {}),
      usedFallbackUnstaged,
      truncated: stat.truncated || quotedStat.truncated || diff.truncated || quotedDiff.truncated
    })
    const presetId = agent.presetId?.trim()
    const preset = presetId ? deps.presets.find((candidate) => candidate.id === presetId) : undefined
    if (presetId && !preset) throw new GitAiError('not-found', 'Git 助手绑定的 API 预设不存在')
    const via = preset ? 'preset-http' : 'backend-cli'
    const raw = preset
      ? await chatCompletion(preset, messages, { model: agent.model?.trim() || undefined, maxTokens: 500, timeoutMs: 12_000, signal })
      : await runReadOnlyBackend(deps, agent, messages.map((message) => message.content).join('\n\n'), signal)
    if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const message = normalizedMessage(raw)
    if (!message) throw new GitAiError('ai-failed', 'Git 助手未返回提交信息')
    return { ok: true, data: { message, via, durationMs: Math.max(0, Date.now() - startedAt), usedFallbackUnstaged, agentName: agent.name } }
  } catch (error) {
    if (signal?.aborted) return failure(new GitAiError('cancelled', '操作已取消'))
    return failure(error)
  }
}

function checkedFiles(files: string[] | undefined): string[] {
  if (files === undefined) return []
  if (!Array.isArray(files)) throw new GitAiError('bad-request', '文件清单无效')
  const checked = files.map((file) => {
    if (typeof file !== 'string' || !file || /[\0\r\n]/.test(file) || path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
      throw new GitAiError('bad-request', '文件清单包含无效路径')
    }
    return file.replace(/\\/g, '/')
  })
  if (Buffer.byteLength(checked.join('\n'), 'utf8') > LIST_BUDGET) throw new GitAiError('bad-request', '文件清单过长')
  return checked
}

async function detectConflictKind(deps: GitAiDeps, dir: string): Promise<GitConflictKind | undefined> {
  const candidates: Array<[string, GitConflictKind]> = [
    ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']
  ]
  for (const [name, kind] of candidates) {
    const result = await readGit(deps, dir, ['rev-parse', '--git-path', name], 8192)
    if (result.truncated) throw new GitAiError('git-failed', 'Git 冲突状态路径过长')
    if (fs.existsSync(path.resolve(dir, result.stdout.trim()))) return kind
  }
  return undefined
}

export async function dispatchGitAgent(deps: GitAiDeps, input: GitDispatchAgentInput): Promise<GitUiResult<GitDispatchAgentData>> {
  let createdId = ''
  try {
    if (!['resolve-conflict', 'review-changes', 'explain-commit', 'split-commits'].includes(input.action)) {
      throw new GitAiError('bad-request', '不支持的 Git 任务类型')
    }
    if (input.conflictKind !== undefined && !['merge', 'rebase', 'cherry-pick', 'revert'].includes(input.conflictKind)) {
      throw new GitAiError('bad-request', '不支持的冲突类型')
    }
    const agentId = input.agentId || deps.defaultTaskAgentId
    const agent = agentId ? deps.agents.find((candidate) => candidate.id === agentId) : deps.agents.find((candidate) => !isSystemAgent(candidate))
    if (!agent || isSystemAgent(agent)) throw new GitAiError('bad-request', '请选择非系统成员执行 Git 任务')
    const files = checkedFiles(input.files)
    const context: Parameters<typeof buildGitTaskPrompt>[0] = {
      action: input.action,
      ...(input.note?.trim() ? { quotedNote: quoted(input.note.trim(), 4096) } : {}),
      ...(input.sourceBranch?.trim() ? { quotedSourceBranch: quoted(input.sourceBranch.trim(), 1024) } : {}),
      ...(input.targetBranch?.trim() ? { quotedTargetBranch: quoted(input.targetBranch.trim(), 1024) } : {}),
      ...(input.relatedTaskId?.trim() ? { quotedRelatedTaskId: quoted(input.relatedTaskId.trim(), 1024) } : {})
    }
    const history = await recentHistory(deps, input.dir)
    if (history) context.quotedHistory = quoted(history)
    if (input.action === 'resolve-conflict') {
      const conflict = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--name-only', '--diff-filter=U', '-z'], LIST_BUDGET)
      if (conflict.truncated) throw new GitAiError('git-failed', '冲突文件清单过长，无法完整派发')
      const conflictFiles = conflict.stdout.split('\0').filter(Boolean)
      if (!conflictFiles.length) throw new GitAiError('conflict', '当前没有未解决的冲突文件')
      context.quotedFiles = quoteGitPromptData(conflictFiles.map((file) => JSON.stringify(file)).join('\n'))
      const actualKind = await detectConflictKind(deps, input.dir)
      if (input.conflictKind && actualKind && input.conflictKind !== actualKind) throw new GitAiError('stale-ref', '冲突类型已变化，请刷新后重试')
      context.conflictKind = actualKind ?? input.conflictKind
      const target = await readGit(deps, input.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 8192, undefined, true)
      const currentBranch = target.ok ? target.stdout.trim() : ''
      if (input.targetBranch?.trim() && currentBranch && input.targetBranch.trim() !== currentBranch) throw new GitAiError('stale-ref', '目标分支已变化，请刷新后重试')
      context.quotedTargetBranch = quoted(currentBranch || (input.targetBranch?.trim() ? `${input.targetBranch.trim()}（当前为分离 HEAD，请核实）` : '分离 HEAD，请核实目标分支'), 1024)
      if (!context.quotedSourceBranch) {
        const refs: Record<GitConflictKind, string> = { merge: 'MERGE_HEAD', rebase: 'REBASE_HEAD', 'cherry-pick': 'CHERRY_PICK_HEAD', revert: 'REVERT_HEAD' }
        const source = context.conflictKind
          ? await readGit(deps, input.dir, ['rev-parse', '--verify', '--quiet', `${refs[context.conflictKind]}^{commit}`], 256, undefined, true)
          : undefined
        context.quotedSourceBranch = quoted(source?.ok && source.stdout.trim() ? `${source.stdout.trim()}（分支名未知，请核实）` : '未知，请核实冲突来源', 1024)
      }
    } else if (input.action === 'explain-commit') {
      const sha = input.commitSha?.trim() ?? ''
      if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new GitAiError('bad-request', '请选择有效的提交 SHA')
      const commit = await readGit(deps, input.dir, ['show', ...DIFF_FLAGS, '--format=commit %H%nparents %P%nsubject %s', '--stat', '--patch', sha, '--'], DIFF_BUDGET)
      const summary = limitBytes(quoteGitPromptData(commit.stdout), DIFF_BUDGET)
      context.quotedCommit = summary.text
      context.truncated = commit.truncated || summary.truncated
    } else {
      const status = await readGit(deps, input.dir, ['status', '--short', '--branch', '--untracked-files=all'], LIST_BUDGET)
      if (status.truncated) throw new GitAiError('git-failed', '工作区文件清单过长，无法完整派发')
      context.quotedStatus = quoteGitPromptData(status.stdout)
      if (files.length) context.quotedFiles = quoteGitPromptData(files.join('\n'))
      const pathspec = files.length ? files.map((file) => `:(top,literal)${file}`) : DIFF_PATHS
      const staged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--cached', '--', ...pathspec], DIFF_BUDGET)
      const unstaged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--', ...pathspec], DIFF_BUDGET)
      const summary = limitBytes(quoteGitPromptData(`已暂存：\n${staged.stdout}\n未暂存：\n${unstaged.stdout}`), DIFF_BUDGET)
      context.quotedDiff = summary.text
      context.truncated = staged.truncated || unstaged.truncated || summary.truncated
    }
    const { title, prompt } = buildGitTaskPrompt(context)
    const task = await deps.createTask({ title, prompt, workdir: input.dir, agentId: agent.id, backend: agent.backend })
    createdId = task.id
    if (!createdId) throw new GitAiError('ai-failed', '创建 Git 任务未返回任务 ID')
    await deps.enqueueTask(task)
    return { ok: true, data: { taskId: task.id, ...(task.issueId ? { issueId: task.issueId } : {}), title: task.title } }
  } catch (error) {
    if (createdId) return failure(new GitAiError('ai-failed', `Git 任务 ${createdId} 已创建但入队失败，请检查任务状态：${error instanceof Error ? error.message : String(error)}`))
    return failure(error)
  }
}
