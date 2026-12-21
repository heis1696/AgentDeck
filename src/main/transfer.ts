// 跨队长转接（Leader Transfer）：纯 Node 上下文打包模块（零 electron 依赖、0 Token 本地提取）。
import type { ExecutionOwner, Goal, GoalCheckpoint, Issue, Task, TaskEvent, TaskTransferMeta, ThinkingLevel, ThinkingSource } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import { deriveSegmentId } from '../shared/dispatch-identity'
import type { Agent } from './agents'
import type { IssueTransferPreviewStats, WorkspaceGitSummary } from '../shared/contracts'
import { findHandoffSuccessor } from './handoff'
import { isIntegrationBranch, isLegacyMislabeledIntegrationBranch, resolveInheritedIntegrationState } from './git'
import { goalLaunchPrompt } from './prompts/goal'
import { sanitizeTransferText } from './prompts/handoff'
import { sameExecutionOwner, type TaskStore } from './store'

export { sanitizeTransferText }

export const DEFAULT_TRANSFER_INSTRUCTION = '请先核实当前工作区与 Git 状态，承接上一任队长的进展，继续完成本 Issue 尚未完成的工作。'
export const TRANSFER_SUMMARY_MAX_CHARS = 8_000

const ORIGIN_PROMPT_MAX_CHARS = 1_400
const TURNS_BUDGET_CHARS = 2_600
const TURN_USER_MAX_CHARS = 400
const TURN_ASSISTANT_MAX_CHARS = 900
const MAX_TOUCHED_FILES = 25
const MAX_WORKERS = 12

function clipText(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`
}

/** 沿 continuesFrom 从源任务向前追溯完整接力链（防环，返回时间正序 [origin, ..., sourceTask]） */
export function collectTransferChain(sourceTask: Task, allTasks: readonly Task[]): Task[] {
  const byId = new Map(allTasks.map((task) => [task.id, task]))
  const seen = new Set<string>()
  const chain: Task[] = []
  let current: Task | undefined = sourceTask
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    chain.push(current)
    current = current.continuesFrom ? byId.get(current.continuesFrom) : undefined
  }
  return chain.reverse()
}

/** 保留干净 Issue 标题（剥除阶段接力前导 ▶ 修饰，不让看板卡片标题被摘要首行覆盖） */
export function resolveTransferTitle(sourceIssue: Pick<Issue, 'title'> | undefined, sourceTask: Pick<Task, 'title'>): string {
  const clean = (text: string) => text.replace(/^(?:\s*▶\s*)+/, '').trim()
  return clean(sourceIssue?.title ?? '') || clean(sourceTask.title) || '未命名任务'
}

interface TransferTurn {
  user?: string
  assistant: string
}

/** 归并用户提问、流式 text 与 final 结论：旧队长在流式中途因配额耗尽中断时也能保留未结输出 */
function collectTransferTurns(events: readonly TaskEvent[], fallbackResult?: string): TransferTurn[] {
  const turns: TransferTurn[] = []
  let currentUser: string | undefined
  let streamed = ''
  let lastFinal = ''

  const flush = () => {
    const assistant = (lastFinal || streamed).trim()
    if (assistant || currentUser) {
      turns.push({ ...(currentUser ? { user: currentUser } : {}), assistant })
    }
    currentUser = undefined
    streamed = ''
    lastFinal = ''
  }

  for (const event of events) {
    if (event.kind === 'user') {
      if (currentUser !== undefined || lastFinal || streamed) flush()
      const txt = event.text?.trim()
      if (txt) currentUser = txt
    } else if (event.kind === 'text' && event.text) {
      streamed += event.text
    } else if (event.kind === 'final' && event.text?.trim()) {
      lastFinal = event.text.trim()
      flush()
    }
  }
  if (currentUser !== undefined || lastFinal || streamed) flush()

  if (turns.length === 0 && fallbackResult?.trim()) {
    turns.push({ assistant: fallbackResult.trim() })
  }
  return turns.filter((turn) => turn.assistant.trim().length > 0 || (turn.user && turn.user.trim().length > 0))
}

function summarizePendingQuestion(task: Task): string {
  const pending = task.pendingQuestion
  if (!pending || pending.status !== 'pending') return ''
  const parts = [pending.title?.trim(), ...(pending.questions ?? []).map((q) => q.question?.trim())].filter(Boolean)
  return clipText(parts.join('；') || '存在待用户确认的选项栏问题', 360)
}

export function buildTransferContext(input: {
  sourceTask: Task
  sourceIssue?: Pick<Issue, 'id' | 'identifier' | 'title'>
  chain?: readonly Task[]
  allTasks: readonly Task[]
  readEvents: (taskId: string) => readonly TaskEvent[]
  gitSummary?: WorkspaceGitSummary
  agents?: readonly Pick<Agent, 'id' | 'name' | 'backend'>[]
}): { summary: string; stats: IssueTransferPreviewStats } {
  const { sourceTask: task, allTasks, gitSummary: git } = input
  const chain = input.chain?.length ? input.chain : collectTransferChain(task, allTasks)
  const chainIds = new Set(chain.map((c) => c.id))
  const children = allTasks.filter((t) => t.parentTaskId === task.id && !t.council && !t.officeAgentId && !t.meetingId && t.meetingTaskRole !== 'member' && t.meetingTaskRole !== 'investigation')
  const relatedChildren = allTasks.filter((t) => t.parentTaskId && chainIds.has(t.parentTaskId) && !t.council && !t.officeAgentId && !t.meetingId)
  const events = input.readEvents(task.id)
  const turns = collectTransferTurns(events, task.result)

  const files = new Set<string>()
  const addFile = (raw: string | undefined) => {
    const clean = raw?.trim()
    if (clean) files.add(clean)
  }
  for (const t of [...chain, ...relatedChildren]) {
    for (const line of (t.gitStat || '').split(/\r?\n/)) {
      const bar = line.indexOf('|')
      if (bar > 0) addFile(line.slice(0, bar))
    }
    const tEvents = t.id === task.id ? events : input.readEvents(t.id)
    for (const e of tEvents) {
      const data = e.data as { edit?: { file?: unknown } } | undefined
      if (typeof data?.edit?.file === 'string') addFile(data.edit.file)
    }
  }

  const agentNameOf = (t: Pick<Task, 'agentId' | 'backend'>) =>
    input.agents?.find((a) => a.id === t.agentId)?.name || t.agentId || t.backend

  const headLabel = `${input.sourceIssue?.identifier || task.issueId || ''} ${resolveTransferTitle(input.sourceIssue, task)}`.trim()
  const chainDesc = chain.length > 1
    ? `\n前序接力（共 ${chain.length} 棒）：${chain.map((t, idx) => `#${idx + 1} ${agentNameOf(t)}(${t.backend}/${t.status})`).join(' → ').slice(0, 700)}`
    : ''
  const intro = [
    '【Issue 与原始目标】',
    headLabel,
    `工作区：${task.workdir || '未绑定'}`,
    `原始目标：\n${clipText(chain[0].prompt || task.prompt, ORIGIN_PROMPT_MAX_CHARS)}${chainDesc}`
  ].join('\n')

  const failure = [task.failure?.title, task.failure?.code, task.error, task.failure?.hint].filter(Boolean).join('；')
  const pendingSummary = summarizePendingQuestion(task)
  const statusLines = [
    '【原队长中断/结束状态】',
    `${agentNameOf(task)}（${task.backend}） · 状态：${task.status}`
  ]
  if (failure) statusLines.push(`失败信息：${clipText(failure, 600)}`)
  if (pendingSummary) statusLines.push(`挂起提问（转接时自动取消）：${pendingSummary}`)
  const status = statusLines.join('\n')

  const gitLines = ['【工作区与 Git 现场】']
  if (git?.ok) {
    gitLines.push(`分支：${git.branch || '未知'}；ahead ${git.ahead ?? 0} / behind ${git.behind ?? 0}；未暂存 ${git.unstaged ?? 0} / 已暂存 ${git.staged ?? 0} / 未跟踪 ${git.untracked ?? 0}`)
    if (git.lastCommit) gitLines.push(`最近提交：${git.lastCommit.hash} ${git.lastCommit.subject}`)
  } else {
    gitLines.push('Git 状态不可用或非 Git 仓库')
  }
  const firstPendingBranch = (task.integration?.pendingBranches ?? []).find((b) => Boolean(b?.trim()))
  const effectiveIntegrationBranch = firstPendingBranch
    || (task.integration?.branch && isIntegrationBranch(task.integration.branch) ? task.integration.branch : undefined)
  if (task.integration && (task.integration.branch || task.integration.note || firstPendingBranch)) {
    const mode = task.integration.mode
    if (mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(task.integration) && !firstPendingBranch) {
      gitLines.push(`集成状态：${task.integration.note || `改动已应用到 ${task.integration.branch || '当前分支'}`}`)
    } else if (mode === 'dismissed') {
      gitLines.push(`集成状态：${task.integration.note || '集成分支已弃用 / 已人工同步'}`)
    } else if (mode === 'fallback_dirty' || mode === 'fallback_conflict' || mode === 'failed') {
      gitLines.push(`待处理集成分支：${[effectiveIntegrationBranch || task.integration.branch, task.integration.note].filter(Boolean).join(' · ')}`)
    } else {
      gitLines.push(`集成分支：${[effectiveIntegrationBranch || task.integration.branch, task.integration.note].filter(Boolean).join(' · ')}`)
    }
  }
  const fileList = [...files].slice(0, MAX_TOUCHED_FILES)
  gitLines.push(`涉及/改动文件（共 ${files.size} 个）：${fileList.length ? fileList.join('、').slice(0, 1000) : '无记录'}`)
  const gitText = gitLines.join('\n')

  const workerText = children.length
    ? `【已派发队员进展（共 ${children.length} 个）】\n${children.slice(0, MAX_WORKERS).map((c) => `- #${c.workerIndex ?? '?'} · ${clipText(c.title, 80)} · ${c.backend} · ${c.status} · ${c.worktree?.branch || c.integration?.branch || '-'}${c.result || c.error ? ` · ${clipText(c.result || c.error || '', 140)}` : ''}`).join('\n')}`
    : ''

  // 倒序填充预算、正序输出（保持时间先后顺序，便于新队长顺着推理链阅读）
  const selectedTurns: string[] = []
  let used = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    const parts: string[] = []
    if (turn.user) parts.push(`- 用户：${clipText(turn.user, TURN_USER_MAX_CHARS)}`)
    if (turn.assistant) parts.push(`- 结论：${clipText(turn.assistant, TURN_ASSISTANT_MAX_CHARS)}`)
    const block = parts.join('\n')
    if (!block) continue
    if (selectedTurns.length > 0 && used + block.length + 2 > TURNS_BUDGET_CHARS) break
    selectedTurns.unshift(block)
    used += block.length + 2
  }
  const conversation = `【近期关键对话与结论（按时间顺序）】\n${selectedTurns.join('\n\n') || '无记录'}`

  const rawSummary = [
    clipText(intro, 1_900),
    clipText(status, 950),
    clipText(gitText, 1_200),
    workerText ? clipText(workerText, 1_650) : '',
    clipText(conversation, 2_700)
  ].filter(Boolean).join('\n\n')
  const summary = clipText(sanitizeTransferText(rawSummary), TRANSFER_SUMMARY_MAX_CHARS)

  const statsIntegrationBranch = task.integration
    && task.integration.mode !== 'dismissed'
    && !(task.integration.mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(task.integration) && !firstPendingBranch)
    ? effectiveIntegrationBranch
    : undefined

  return {
    summary,
    stats: {
      chainLength: chain.length,
      turnsCount: turns.length,
      childrenCount: children.length,
      touchedFilesCount: files.size,
      ...(git?.ok && git.branch ? { gitBranch: git.branch } : {}),
      ...(git?.ok ? { gitDirtyCount: (git.staged ?? 0) + (git.unstaged ?? 0) + (git.untracked ?? 0) } : {}),
      ...(statsIntegrationBranch ? { integrationBranch: statsIntegrationBranch } : {}),
      ...(task.failure?.code ? { failureCode: task.failure.code } : {})
    }
  }
}

/** 绑定目标模式（Goal）时为转接后继组装正式 Goal 协议提示词（保留当前规格完成/停止条件、上次 checkpoint 与 GOAL_BLOCK），并附带用户补充指示 */
export function buildGoalTransferPrompt(
  goal: Pick<Goal, 'text' | 'runCount' | 'acceptanceCriteria' | 'completionConditions' | 'stopConditions'>,
  previous: Pick<GoalCheckpoint, 'summary' | 'nextPlan' | 'incompleteConditions'> | null | undefined,
  userInstruction?: string
): string {
  const criteria = goal.acceptanceCriteria?.map((c) => c.text.trim()).filter(Boolean) ?? []
  const resultConditions = criteria.length ? criteria : goal.completionConditions
  const base = goalLaunchPrompt({
    goalText: goal.text,
    phaseIndex: Math.max(1, goal.runCount),
    resultConditions,
    stopConditions: goal.stopConditions,
    previous: previous ?? null
  })
  const extra = userInstruction?.trim()
  if (!extra) return base
  return `【转接补充指令】\n${extra}\n\n${base}`
}

export interface ResolveTransferTaskInput {
  sourceTaskId: string
  issueId: string
  expectedRunId?: string
  expectedExecutionOwner?: ExecutionOwner
  title: string
  prompt: string
  workdir: string
  agentId: string
  backend: string
  handoff: string
  transfer: TaskTransferMeta
  goalId?: string
  phaseIndex?: number
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  parked?: boolean
}

export type ResolveTransferTaskResult =
  | { ok: true; task: Task; created: boolean }
  | { ok: false; error: string }

/**
 * 原子化提交队长转接后继：在单个存储事务内复核源任务最新状态、运行身份与是否已被取代，
 * 杜绝同源重复转接与历史旧棒绕过最新执行；对相同源任务与目标队长的重放请求保持幂等返回同一后继。
 */
export function resolveTransferTask(
  store: Pick<TaskStore, 'transaction'>,
  input: ResolveTransferTaskInput
): ResolveTransferTaskResult {
  return store.transaction((tx): ResolveTransferTaskResult => {
    const source = tx.get(input.sourceTaskId)
    if (!source) return { ok: false, error: '原任务不存在或已被清理' }
    const all = tx.list()
    const existing = findHandoffSuccessor(all, { id: source.id, issueId: input.issueId })
    if (existing) {
      if (existing.transfer?.toAgentId === input.agentId) {
        return { ok: true, task: existing, created: false }
      }
      return { ok: false, error: '该任务已被更新的执行取代，请在 Issue 最新执行上发起转接' }
    }
    const supersededByNewer = all.some((candidate) =>
      candidate.id !== source.id
      && candidate.issueId === input.issueId
      && !candidate.parentTaskId
      && !candidate.suppressIssue
      && candidate.status !== 'cancelled'
      && candidate.createdAt > source.createdAt
    )
    if (supersededByNewer) {
      return { ok: false, error: '该任务已不是 Issue 的最新执行，请切换到最新执行后再发起转接' }
    }
    if (source.status === 'running' || source.status === 'queued') {
      return { ok: false, error: '原任务仍在运行或排队中，无法转接' }
    }
    if (source.runId !== input.expectedRunId || !sameExecutionOwner(source.executionOwner, input.expectedExecutionOwner)) {
      return { ok: false, error: '原任务执行状态已变化，请刷新后重试' }
    }
    // 转接后继与源任务同一 familyId（家族身份跨队长延续）
    const familyId = resolveFamilyId(source, new Map(all.map((task) => [task.id, task])))
    const inherited = resolveInheritedIntegrationState(source, input.workdir, '沿用上一任队长集成分支')
    const exemptFromDispatchIdentity = Boolean(source.officeAgentId || source.meetingId)
    const inheritedRequestSpanId = exemptFromDispatchIdentity
      ? undefined
      : (typeof source.requestSpanId === 'string' && source.requestSpanId.trim() ? source.requestSpanId.trim() : undefined)
    const created = tx.create({
      title: input.title,
      prompt: input.prompt,
      workdir: inherited.workdir,
      issueId: input.issueId,
      continuesFrom: source.id,
      trigger: 'handoff',
      ...(familyId.trim() ? { familyId: familyId.trim() } : {}),
      agentId: input.agentId,
      backend: input.backend,
      ...(inherited.integration ? { integration: inherited.integration } : {}),
      ...(inherited.worktree ? { worktree: inherited.worktree } : {}),
      ...(input.handoff.trim() ? { handoff: input.handoff.trim() } : {}),
      transfer: input.transfer,
      ...(input.goalId ? { goalId: input.goalId } : {}),
      ...(input.phaseIndex !== undefined ? { phaseIndex: input.phaseIndex } : {}),
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
      ...(input.thinkingReason?.trim() ? { thinkingReason: input.thinkingReason.trim().slice(0, 120) } : {}),
      ...(input.skipTriage ? { skipTriage: true } : {}),
      ...(input.parked ? { parked: true } : {}),
      ...(inheritedRequestSpanId ? { requestSpanId: inheritedRequestSpanId } : {})
    })
    if (!exemptFromDispatchIdentity) {
      tx.update(created.id, { segmentId: deriveSegmentId(created.id) })
    }
    return { ok: true, task: tx.get(created.id) ?? created, created: true }
  })
}
