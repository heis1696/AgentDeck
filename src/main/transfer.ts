import type { Issue, Task, TaskEvent } from '../shared/types'
import type { Agent } from './agents'
import type { IssueTransferPreviewStats, WorkspaceGitSummary } from '../shared/contracts'

export const DEFAULT_TRANSFER_INSTRUCTION = '请先核实当前工作区与 Git 状态，承接上一任队长的进展，继续完成本 Issue 尚未完成的工作。'
export const TRANSFER_SUMMARY_MAX_CHARS = 8_000

export function collectTransferChain(sourceTask: Task, allTasks: readonly Task[]): Task[] {
  const byId = new Map(allTasks.map((task) => [task.id, task]))
  const seen = new Set<string>()
  const chain: Task[] = []
  let current: Task | undefined = sourceTask
  while (current && !seen.has(current.id)) {
    seen.add(current.id); chain.push(current)
    current = current.continuesFrom ? byId.get(current.continuesFrom) : undefined
  }
  return chain.reverse()
}

export function resolveTransferTitle(sourceIssue: Pick<Issue, 'title'> | undefined, sourceTask: Pick<Task, 'title'>): string {
  const clean = (text: string) => text.replace(/^(?:\s*▶\s*)+/, '').trim()
  return clean(sourceIssue?.title ?? '') || clean(sourceTask.title)
}
export function sanitizeTransferText(text: string): string {
  return text.replace(/<(?=\/?(?:delegate|continue|consult|round|review|checkpoint)\b)/gi, '＜')
}

export function buildTransferContext(input: { sourceTask: Task; sourceIssue?: Pick<Issue, 'id' | 'identifier' | 'title'>; chain?: readonly Task[]; allTasks: readonly Task[]; readEvents: (taskId: string) => readonly TaskEvent[]; gitSummary?: WorkspaceGitSummary; agents?: readonly Pick<Agent, 'id' | 'name' | 'backend'>[] }): { summary: string; stats: IssueTransferPreviewStats } {
  const { sourceTask: task, allTasks, gitSummary: git } = input
  const chain = input.chain?.length ? input.chain : collectTransferChain(task, allTasks)
  const children = allTasks.filter((t) => t.parentTaskId === task.id && !t.council && !t.officeAgentId && !t.meetingId)
  const related = allTasks.filter((t) => chain.some((c) => c.id === t.parentTaskId))
  const events = input.readEvents(task.id)
  let turnsCount = 0, turnOpen = false
  for (const event of events) {
    if (event.kind === 'user' && event.text?.trim()) { if (turnOpen) turnsCount++; turnOpen = true }
    else if (event.kind === 'text' && event.text?.trim()) turnOpen = true
    else if (event.kind === 'final' && event.text?.trim()) { turnsCount++; turnOpen = false }
  }
  if (turnOpen) turnsCount++
  if (!turnsCount && task.result?.trim()) turnsCount = 1
  const files = new Set<string>()
  for (const t of [...chain, ...related]) {
    for (const line of (t.gitStat || '').split('\n')) {
      const match = line.match(/^\s*(.+?)\s+\|\s+\d/)
      if (match) files.add(match[1].trim())
    }
    for (const e of input.readEvents(t.id)) {
      const data = e.data as { edit?: { file?: unknown } } | undefined
      if (typeof data?.edit?.file === 'string' && data.edit.file.trim()) files.add(data.edit.file.trim())
    }
  }
  const agent = input.agents?.find((a) => a.id === task.agentId)
  const intro = `【Issue 与原始目标】
${input.sourceIssue?.identifier || task.issueId || ''} ${resolveTransferTitle(input.sourceIssue, task)}
工作区：${task.workdir}
原始目标：${chain[0].prompt.slice(0, 1400)}${chain.length > 1 ? `
前序接力：${chain.map((t) => t.title + '（' + t.status + '）').join(' → ').slice(0, 700)}` : ''}`
  const failure = [task.failure?.title, task.failure?.code, task.error, task.failure?.hint].filter(Boolean).join('；').slice(0, 600)
  const status = `【原队长中断/结束状态】\n${agent?.name || task.agentId || task.backend} / ${task.backend}；状态：${task.status}${failure ? `\n失败：${failure}` : ''}${task.pendingQuestion?.status === 'pending' ? `\n挂起提问：${JSON.stringify(task.pendingQuestion).slice(0, 500)}` : ''}`
  const gitText = `【工作区与 Git 现场】
${git?.ok ? `分支：${git.branch || '未知'}；ahead ${git.ahead ?? 0} / behind ${git.behind ?? 0}；modified ${git.unstaged ?? 0} / staged ${git.staged ?? 0} / untracked ${git.untracked ?? 0}${git.lastCommit ? `
最近提交：${git.lastCommit.hash} ${git.lastCommit.subject}` : ''}` : 'Git 状态不可用'}${task.integration?.branch || task.integration?.note ? `
集成：${task.integration.branch || ''} ${task.integration.note || ''}` : ''}
改动文件：${[...files].slice(0, 25).join('、').slice(0, 1000) || '无记录'}`
  const workerText = children.length ? `【已派发队员进展】\n${children.slice(0, 12).map((c) => `#${c.workerIndex ?? '?'} · ${c.title.slice(0, 80)} · ${c.backend} · ${c.status} · ${c.worktree?.branch || c.integration?.branch || '-'} · ${(c.result || c.error || '').slice(0, 120)}`).join('\n')}` : ''
  let budget = 3200
  const recent: string[] = []
  for (const e of [...events].reverse()) {
    if (!['user', 'final'].includes(e.kind) || !e.text || budget <= 0) continue
    const line = `${e.kind === 'user' ? '用户' : '结论'}：${e.text}`.slice(0, budget)
    recent.push(line); budget -= line.length + 1
  }
  const conversation = `【近期关键对话与结论】\n${recent.join('\n') || (task.result || '无记录').slice(0, 3200)}`
  const summary = sanitizeTransferText([intro.slice(0, 1800), status.slice(0, 900), gitText.slice(0, 1100), workerText.slice(0, 1600), conversation.slice(0, 2500)].filter(Boolean).join('\n\n')).slice(0, TRANSFER_SUMMARY_MAX_CHARS)
  return { summary, stats: { chainLength: chain.length, turnsCount, childrenCount: children.length, touchedFilesCount: files.size, ...(git?.ok && git.branch ? { gitBranch: git.branch } : {}), ...(git?.ok ? { gitDirtyCount: (git.staged ?? 0) + (git.unstaged ?? 0) + (git.untracked ?? 0) } : {}), ...(task.integration?.branch ? { integrationBranch: task.integration.branch } : {}), ...(task.failure?.code ? { failureCode: task.failure.code } : {}) } }
}
