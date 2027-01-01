import type { Task } from '../../shared/types'
import type { TaskStore } from '../store'
import { createRunFeedbackState, TaskFeedbackArchive, type RunFeedbackState } from '../execution/feedback-store'
import type { RunClaim } from '../execution/identity'
import { initialReviewEntries } from '../team-collab/resume'
import type { TaskScopes } from './scopes'

type States = Map<string, RunFeedbackState>

/** 认领已提交，MCP 尚未注册。每个新运行只恢复属于自己的审核窗口。 */
export function openRunFeedback(
  states: States, scopes: TaskScopes, store: Pick<TaskStore, 'get' | 'list'>, claim: RunClaim,
  gate: (child: Task) => { ok: boolean; reason?: string }, resetArchive = false
): RunFeedbackState {
  const { taskId, runId } = claim
  const prev = states.get(taskId)
  if (prev && prev.runId !== runId) prev.phase = 'closed'
  const scope = scopes.of(taskId)
  if (resetArchive) scope.feedbackArchive = undefined
  const archive = scope.feedbackArchive ??= new TaskFeedbackArchive(taskId)
  const created = createRunFeedbackState(taskId, runId, store.get(taskId)?.roundsUsed ?? 0, archive)
  const entries = initialReviewEntries(store, claim, gate)
  if (entries.length) created.registry.registerDelegateBatch(entries)
  states.set(taskId, created)
  return created
}

/** 按身份释放，旧运行的 finally 不得关闭新运行的审核窗口。 */
export function closeRunFeedback(states: States, taskId: string, expected: RunFeedbackState | string, abort: boolean): void {
  const current = states.get(taskId)
  if (!current) return
  const matches = typeof expected === 'string' ? current.runId === expected : current === expected
  if (!matches) return
  if (current.phase === 'active') current.phase = 'closing'
  if (abort && !current.controller.signal.aborted) current.controller.abort()
  current.phase = 'closed'
  states.delete(taskId)
}
