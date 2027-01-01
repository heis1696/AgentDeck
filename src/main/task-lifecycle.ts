// 任务生命周期的共用规则：桌面 IPC、sidecar、保留期清扫、会议删除都从这里取，
// 不再各自手写级联范围与字段清理。纯 Node，不依赖 electron。
import type { Task } from '../shared/types'
import type { TaskExpectation, TaskStore } from './store'
import { relayHold } from './relay-gate'
import { taskIdentity } from './handoff'

/** 任务及其全部后代（按 parentTaskId 逐层展开，防环）。返回顺序沿用传入列表。 */
export function collectTaskCascade(tasks: readonly Task[], rootIds: Iterable<string>): Task[] {
  const ids = new Set(rootIds)
  let grew = true
  while (grew) {
    grew = false
    for (const task of tasks) {
      if (task.parentTaskId && ids.has(task.parentTaskId) && !ids.has(task.id)) {
        ids.add(task.id)
        grew = true
      }
    }
  }
  return tasks.filter((task) => ids.has(task.id))
}

/**
 * 从头重跑要清掉的上一次运行状态。新增运行期字段时只改这里。
 * 自动重试（续会话、保留 attempt）与办公室会话重新引导是另外两种语义，不走本清单。
 */
const FRESH_RUN_RESET = {
  startedAt: undefined,
  endedAt: undefined,
  error: undefined,
  failure: undefined,
  result: undefined,
  sessionId: undefined,
  attempt: undefined,
  runId: undefined,
  executionOwner: undefined,
  relayConclusion: undefined,
  backgroundWait: undefined,
  pendingQuestion: undefined,
  suspended: undefined,
  contextUsage: undefined,
  contextHistory: undefined
} satisfies Partial<Task>

export interface RequeueDeps {
  store: Pick<TaskStore, 'get' | 'updateIf'> & Partial<Pick<TaskStore, 'list'>>
  runner: {
    closeSession: (taskId: string, expected?: TaskExpectation) => Promise<unknown>
    sealInvestigationTask?: (taskId: string) => void
  }
}

export type RequeueResult = { ok: true; task: Task } | { ok: false; error: string }

/**
 * 把已结束的任务放回队列，从头重跑。
 * - `start`：立即可调度，由调用方随后 enqueue；
 * - `park`：停放，等用户手动启动。
 *
 * 先条件提交再清理会话：提交失败说明任务已被新运行取代，不能碰它的会话。
 */
export async function requeueForFreshRun(deps: RequeueDeps, taskId: string, mode: 'start' | 'park'): Promise<RequeueResult> {
  const task = deps.store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  if (task.status === 'running') return { ok: false, error: '任务正在运行，如长时间无输出可先「停止」再重新运行' }
  if (task.status === 'queued') return { ok: false, error: '任务已在队列中等待并发槽位' }
  // 建单门禁未释放的单回队后调度器永不可见，手动启动也释放不了门禁
  if (task.dispatchHold === true) return { ok: false, error: '本单建单未完成（磁盘归属未核实），不能重新运行；请删除本单后重新委派' }
  if (task.teamCollabRef) return { ok: false, error: '请由直属队长追问联合攻坚子单' }
  if (task.teamCollab && (task.teamCollab.intents.length || ['needs_check', 'delivered'].includes(task.teamCollab.status))) {
    return { ok: false, error: '联合攻坚交付待核对或已完成，不能重新运行' }
  }
  const held = relayHold(deps.store.list?.() ?? [task], taskId)
  if (held) return { ok: false, error: held }
  const requeued = deps.store.updateIf(taskId, taskIdentity(task), {
    ...FRESH_RUN_RESET,
    // Keep the prior run until claimRun transfers the plan in the same transaction.
    ...(task.teamCollab ? { runId: task.runId } : {}),
    status: 'queued',
    parked: mode === 'park' ? true : undefined,
    // 停放的接力棒被直接重新运行，等同用户点了启动
    ...(mode === 'start' && task.parked && task.continuesFrom ? { manualStartConfirmedAt: Date.now() } : {})
  })
  if (!requeued) return { ok: false, error: '任务状态已变化，请重试' }
  if (task.investigation === true) deps.runner.sealInvestigationTask?.(taskId)
  await deps.runner.closeSession(taskId, { runId: task.runId, executionOwner: task.executionOwner })
  return { ok: true, task: requeued }
}
