// 只读调查子单的监测归属（首跑绑定、重试换绑、封口）、终局判定与迟到回灌候选。
import type { Task } from '../../../shared/types'
import { isOfficeTask } from '../../agent-sessions'
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import type { TaskExpectation } from '../../store'
import { hasFeedbackReceipt, taskReportVersion } from '../../execution/feedback-journal'
import type { InvestigationTrackingPorts } from './ports'

export class InvestigationTracking {
  constructor(private readonly ports: InvestigationTrackingPorts) {}

  /** 首跑认领后接管调查子单的监测，返回本次自动重试的来源运行。
   *  只有自动重试能换绑原监测；只有登记过待首次启动、且没被取消或人工重跑的排队单能首次绑定。 */
  bindInvestigationRun(task: Task, runId: string): string | undefined {
    const scope = this.ports.taskScopes.of(task.id)
    const retryParentRunId = scope.autoRetryFromRunId
    const awaitingFirstRun = scope.awaitingFirstInvestigationRun
    scope.autoRetryFromRunId = undefined
    scope.awaitingFirstInvestigationRun = false
    if (retryParentRunId) this.ports.runScopes.of(task.id, runId).retryOfRunId = retryParentRunId
    else if (!awaitingFirstRun || task.investigation !== true || task.delegateDeliveredAt) return undefined
    for (const snap of this.ports.monitorManager.list('child-task')) {
      if (!this.ports.monitorManager.isAuthoritativeOwner(snap.monitorId) || snap.delivered) continue
      if (snap.lifecycle === 'ended' && snap.end?.exit !== 'capped') continue
      if (snap.target.id !== task.id || snap.target.runId !== retryParentRunId) continue
      if (retryParentRunId) this.ports.monitorManager.rebindTargetRunId(snap.monitorId, retryParentRunId, runId)
      else this.ports.monitorManager.bindTargetRunId(snap.monitorId, runId)
    }
    return retryParentRunId
  }

  /** 统一封口调查子单的监测绑定权（供 runner.cancel / enforceMeetingGuard / IPC tasks:move & tasks:retry / sidecar 共用）：
   *  1) 未启动即取消/移动/重跑：撤销首次绑定资格并封口未绑定在途/触顶监测，防止后续人工运行冒领旧监测；
   *  2) H1 明确继承的自动重试已重新排队、尚未启动新运行即被取消：消费 retryOriginRunId 精确结算原绑定监测并登记版本期望，
   *     让父调查收到如实取消回执而非误判 superseded（不放宽匿名终态规则，人工重跑仍不可冒领）。 */
  sealInvestigationTask(taskId: string, opts: { settleCancelled?: boolean } = {}): void {
    const scope = this.ports.taskScopes.of(taskId)
    const retryOriginRunId = scope.autoRetryFromRunId
    scope.autoRetryFromRunId = undefined
    scope.awaitingFirstInvestigationRun = false
    if (!opts.settleCancelled) scope.cancelledRetries.clear()
    const cur = opts.settleCancelled ? this.ports.store.get(taskId) : undefined
    for (const snap of this.ports.monitorManager.list('child-task')) {
      if (!this.ports.monitorManager.isAuthoritativeOwner(snap.monitorId) || snap.target.id !== taskId) continue
      if (snap.lifecycle === 'ended' && snap.end?.exit !== 'capped') continue
      if (snap.target.runId === undefined) {
        if (opts.settleCancelled) {
          this.ports.monitorManager.settleTarget(snap.monitorId, 'failed')
        } else if (snap.lifecycle !== 'ended') {
          this.ports.monitorManager.release(snap.monitorId, 'superseded')
        }
        continue
      }
      if (opts.settleCancelled && retryOriginRunId !== undefined && snap.target.runId === retryOriginRunId) {
        const hasLineage = !!(cur && this.isInvestigationSettled(cur) && cur.runId === undefined)
        if (hasLineage) {
          scope.cancelledRetries.set(snap.monitorId, {
            originRunId: retryOriginRunId,
            expected: this.childVersionExpectation(cur!)
          })
        }
        const settled = this.ports.monitorManager.settleCancelledRetry(snap.monitorId, retryOriginRunId)
        if (!settled && hasLineage) scope.cancelledRetries.delete(snap.monitorId)
      }
    }
  }

  /** 为调查子单终局快照生成条件核验期望（含无 runId 的排队取消态），防发送期间人工重跑后被旧回执盖戳 */
  childVersionExpectation(snap: Task): TaskExpectation {
    const owner = effectiveDelegateOwner(snap)
    return {
      status: snap.status,
      runId: snap.runId,
      executionOwner: snap.executionOwner,
      attempt: snap.attempt,
      endedAt: snap.endedAt,
      reportVersionDigest: taskReportVersion(snap),
      ...(owner ? { delegateOwnerRunId: owner } : {})
    }
  }

  /** 调查子单是否已到终局：failed 但仍挂着自动重试（如 429 退避）的不算——与委派循环同一口径，
   *  否则会把「正在重试」报成失败，还会让重试成功后的报告被送达标记挡掉。 */
  isInvestigationSettled(task: Task): boolean {
    return task.status === 'done' || task.status === 'cancelled'
      || (task.status === 'failed' && !this.ports.hasPendingRetry(task.id))
  }

  /** 迟到调查回灌是否适用于本会话（办公室/会议会话的调查只在发言回合内有意义） */
  supportsLateInvestigationDelivery(task: Task): boolean {
    return !task.parentTaskId && !isOfficeTask(task) && !task.council
  }

  /** 迟到调查回灌的候选：本领队名下带调查标记、现已终局却从未送达的只读调查子单（失败/取消同样如实告知）。
   *  办公室/会议会话不适用——它们的调查只在发言回合内有意义。 */
  undeliveredInvestigations(task: Task): Task[] {
    if (!this.supportsLateInvestigationDelivery(task)) return []
    return this.ports.store.list().filter((child) => child.investigation === true && child.parentTaskId === task.id
      && !child.delegateDeliveredAt
      && this.isInvestigationSettled(child)
      && !hasFeedbackReceipt(task, child))
  }

  /** 迟到调查回灌的单篇原始正文（不做硬截断，由统一预算管线与无损副本承载全文） */
  lateInvestigationRawText(child: Task): string {
    return child.status === 'done'
      ? (child.result?.trim() ? child.result : '（调查没有返回文字）')
      : `调查任务 ${child.status}：${child.error ?? '无最终报告'}`
  }
}
