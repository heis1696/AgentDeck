// 首跑认领与认领后的同步准备。
import { createExecutionOwner } from '../../persistence'
import type { RunClaim } from '../../execution/identity'
import { runCondition } from '../../execution/identity'
import type { FirstRunClaimPorts } from './ports'
import type { ClaimedFirstRun, FirstRunProgress } from './state'

/** 准入校验与 queued → running 认领；返回 null 表示没有启动任何东西 */
export function claimFirstRun(ports: FirstRunClaimPorts, taskId: string): ClaimedFirstRun | null {
  if (ports.shuttingDown) return null
  const task = ports.store.get(taskId)
  if (!task || task.status !== 'queued') return null
  if (!ports.enforceMeetingGuard(task)) return null
  ports.doomWindows.forget(taskId)
  const backend = ports.backends.get(task.backend)
  if (!backend) {
    ports.failTask(taskId, `未知后端: ${task.backend}`)
    ports.pushTask(taskId)
    return null
  }
  const runId = ports.newRunId(taskId)
  // Start a backend only after the queued -> running claim commits. The
  // expectation is the exact record observed when the scheduler decided to
  // dispatch: another instance (or another callback) that already claimed
  // this Task makes the claim fail, so the backend is never started twice.
  const owner = createExecutionOwner()
  const initialTransport = ports.resolveDelegationTransport(backend)
  const claimed = ports.store.claimRun(taskId, {
    status: 'queued',
    runId: task.runId,
    executionOwner: task.executionOwner
  }, runId, owner, {
    startedAt: Date.now(),
    ...(task.predictionRunModel ? { predictionRunModel: undefined } : {}),
    endedAt: undefined,
    error: undefined,
    failure: undefined,
    // 新跑清旧收官：重跑（手动重试/自动重试）必须先抹掉上一棒的收官声明，防旧结论冒充本次交付
    ...(task.relayConclusion ? { relayConclusion: undefined } : {}),
    // 新跑防御性清残留后台等待态，防上一回合未清的横幅带入新回合
    ...(task.backgroundWait ? { backgroundWait: undefined } : {}),
    // 防御性清残留挂起态（中断/恢复残留不得带入新回合）
    ...(task.suspended ? { suspended: undefined } : {}),
    // §17.2：子单重新进入运行态时清除旧运行残留的送达戳，确保在途运行绝不带送达戳
    ...(task.parentTaskId && task.delegateDeliveredAt !== undefined ? { delegateDeliveredAt: undefined } : {}),
    ...(!task.delegationTransport ? { delegationTransport: initialTransport } : {})
  })
  if (!claimed) {
    // Nothing was started: the Task either moved on (foreign running owner is
    // never adopted) or is parked. Re-project the durable state and stop.
    ports.pushTask(taskId)
    return null
  }
  const claim: RunClaim = { taskId, runId, owner }
  return { taskId, task, claimed, backend, runId, claim }
}

/** 认领成功后的同步准备：登记本次执行、盖跨度戳并记下首条用户事件。全程零 await */
export function openFirstRun(ports: FirstRunClaimPorts, run: ClaimedFirstRun, progress: FirstRunProgress) {
  const { taskId, task, claimed, backend, runId, claim } = run
  const { collabProtocol: sessionCollabProtocol, reservedTicket } = ports.openClaimedRun(claim, backend, 'new', { resetArchive: !claimed.sessionId })
  ports.runtimeStatus?.beginRun(taskId, runId, 'preparing', {
    detail: '认领任务并初始化运行上下文',
    clearReply: true
  })
  const retryParentRunId = ports.bindInvestigationRun(task, runId)
  const userSpanStamp = ports.requestSpans.stampRun({ claim, task: claimed, backend, collabProtocol: sessionCollabProtocol })
  if (claimed.parentTaskId && claimed.dispatchId) {
    ports.recordChildDispatchAttempt(claimed, runId, 'run', { isAutoRetry: Boolean(retryParentRunId) })
  }
  ports.pushTask(taskId)
  progress.failReasonPrefix = '启动日志持久化失败'
  ports.recordUser(taskId, task.prompt, runCondition(claim), userSpanStamp)
  progress.failReasonPrefix = null
  return { sessionCollabProtocol, reservedTicket, retryParentRunId }
}
