// 只读调查：建单、批量挂起等待、监测归属与版本期望核验，产出带类型回执。
import { recordDispatchInvestigation } from '../../../shared/dispatch-identity'
import type { Task } from '../../../shared/types'
import type { InvestigateCall } from '../../collab-types'
import { waitForChildTasks, type ChildWaitTuning } from '../../execution/child-wait'
import { runCondition } from '../../execution/identity'
import { waitTotalCapMs } from '../../execution/wait-policy'
import type { InvestigateBatchPorts } from './ports'
import type { InvestigateHandler, InvestigateReceipt } from './types'

export class InvestigateBatch {
  constructor(private readonly ports: InvestigateBatchPorts) {}

  /** 标记由 createInvestigateHandler 构造的生产处理器，使同回合多项只读调查可批量建单并真正并行等待 */
  private readonly investigateBatchWait = new WeakMap<InvestigateHandler, ChildWaitTuning>()

  batchWaitOf(handler: InvestigateHandler): ChildWaitTuning | undefined {
    return this.investigateBatchWait.get(handler)
  }

  /** 只读调查建单（execution/child-spawner.ts），并在领队派单账记一次调查 */
  async spawnInvestigateChild(taskId: string, call: InvestigateCall): Promise<Task | null> {
    const child = await this.ports.childSpawner.spawnInvestigateChild(taskId, call)
    if (child) {
      const parent = this.ports.store.get(taskId)
      if (parent && !this.ports.isDispatchIdentityExempt(parent)) {
        const spanId = child.requestSpanId?.trim() || parent.requestSpanId?.trim()
        if (spanId) {
          const leaderCapable = this.ports.isLeaderCapable(parent, this.ports.backendOf(parent.backend))
          this.ports.mutateDispatchLedgerBestEffort(
            taskId,
            spanId,
            (ledger, latestTask) => {
              const base = this.ports.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
                runId: latestTask.runId,
                leaderCapable,
                exempt: false
              })
              return recordDispatchInvestigation(base, { requestSpanId: spanId })
            },
            { leaderCapable, exempt: false }
          )
        }
      }
    }
    return child
  }

  /** 生产调查处理器（index.ts 接线；smoke 经 wait 注入调参）：建只读调查子单 → 经统一子任务等待原语
   *  等其终态 → 带类型回执。不设固定时限：子单在推进就一直等；等待期间让出调度槽（挂起态 investigating）
   *  并按心跳把「仍在等」落到领队时间线。触顶或子单失败一律如实回执，绝不伪装成调查报告。
   *  同回合存在多项调查时，completeInvestigates 走 runInvestigateBatch 一次性建单并并行等待。 */
  createInvestigateHandler(wait: ChildWaitTuning = {}): InvestigateHandler {
    const handler: InvestigateHandler = async ({ sourceTaskId, call, depth }) => {
      const [receipt] = await this.runInvestigateBatch(sourceTaskId, [call], depth, wait)
      return receipt ?? null
    }
    this.investigateBatchWait.set(handler, wait)
    return handler
  }

  /** 同回合多项只读调查批量执行：一次性全部建单入队（避免第 2 单苦等第 1 单结束才创建与串行执行），
   *  再经单次 waitForChildTasks 统一挂起让位（waitingCount 如实反映全部在途数）并按原序汇总回执；
   *  同时完整保留 M2/B3/H1/H2 MonitorManager 归属绑定、重试换绑与版本期望核验。 */
  async runInvestigateBatch(
    sourceTaskId: string,
    calls: readonly InvestigateCall[],
    depth: number,
    wait: ChildWaitTuning = {},
    wake?: {
      /** 提前唤醒条件（如在途派单出现终局失败）：成立即放弃本次等待、不产出回执 */
      wakeIf?: () => boolean
      onWoken?: () => void
      /** 续等：上次被唤醒的调查子单（calls 下标 → 子单 id），跳过建单直接重新等待 */
      resume?: ReadonlyMap<number, string>
      onSpawned?: (spawned: Map<number, string>) => void
    }
  ): Promise<Array<InvestigateReceipt | null>> {
    const results: Array<InvestigateReceipt | null> = new Array(calls.length).fill(null)
    // H1：建单前先冻结父运行归属，防止异步建单期间父任务换代后旧调查借新运行挂起/抢槽
    const claim = this.ports.claimOf(sourceTaskId)
    if (!claim || !this.ports.isCurrentRun(claim)) return results
    const spawned: Array<{ index: number; call: InvestigateCall; child: { id: string } }> = []
    const spawnedIds = new Map<number, string>()
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]
      if (depth >= 1) {
        results[i] = { kind: 'failed', text: '调查深度已达上限；请基于已有信息判断。' }
        continue
      }
      const resumedId = wake?.resume?.get(i)
      if (resumedId) {
        spawned.push({ index: i, call, child: { id: resumedId } })
        continue
      }
      const child = await this.ports.spawnInvestigateChild(sourceTaskId, call)
      if (!this.ports.isCurrentRun(claim)) return calls.map(() => null)
      if (!child) {
        results[i] = { kind: 'failed', text: `调查未能接单：${call.to}` }
        continue
      }
      const freshChild = this.ports.store.get(child.id) ?? child
      if (!(freshChild.runId ?? child.runId) && freshChild.status === 'queued') {
        this.ports.taskScopes.of(child.id).awaitingFirstInvestigationRun = true
      }
      spawnedIds.set(i, child.id)
      spawned.push({ index: i, call, child })
    }
    if (!spawned.length) return results
    wake?.onSpawned?.(spawnedIds)
    const capMs = wait.totalCapMs ?? waitTotalCapMs()
    const capLabel = capMs < 120_000 ? `${Math.max(1, Math.round(capMs / 1000))} 秒` : `${Math.round(capMs / 60_000)} 分钟`
    const settledSnapshots = new Map<string, Task>()
    let singleMonitorId: string | undefined
    const singleTarget = spawned.length === 1 ? spawned[0] : undefined
    const singleFresh = singleTarget ? this.ports.store.get(singleTarget.child.id) : undefined
    const singleInitialRunId = singleTarget ? singleFresh?.runId : undefined
    const exit = await waitForChildTasks({
      ids: () => spawned.map((item) => item.child.id),
      get: (id) => this.ports.store.get(id),
      isSettled: (task) => {
        const settled = this.ports.isInvestigationSettled(task)
        if (settled && !settledSnapshots.has(task.id)) settledSnapshots.set(task.id, { ...task })
        return settled
      },
      wakeIf: wake?.wakeIf,
      active: () => this.ports.isCurrentRun(claim),
      onWaiting: (live) => {
        if (live > 0) {
          const firstActive = spawned.find((item) => {
            const latest = this.ports.store.get(item.child.id)
            return !latest || !this.ports.isInvestigationSettled(latest)
          })?.child.id ?? spawned[0]?.child.id
          this.ports.suspendForWait(sourceTaskId, claim, {
            reason: 'investigating',
            waitingCount: live,
            ...(firstActive ? { targetId: firstActive } : {})
          })
        } else {
          return this.ports.resumeFromWait(sourceTaskId, claim)
        }
      },
      onHeartbeat: ({ elapsedMs }) => {
        const waited = elapsedMs < 60_000 ? `${Math.max(1, Math.round(elapsedMs / 1000))} 秒` : `${Math.round(elapsedMs / 60_000)} 分钟`
        const liveItems = spawned.filter((item) => {
          const latest = this.ports.store.get(item.child.id)
          return latest ? !this.ports.isInvestigationSettled(latest) : false
        })
        if (liveItems.length <= 1) {
          const target = liveItems[0] ?? spawned[0]
          const latest = this.ports.store.get(target.child.id)
          this.ports.note(
            sourceTaskId,
            `⏳ 等待只读调查（${target.call.to}）：已 ${waited}，子单${latest ? (latest.status === 'queued' ? '排队中' : '运行中') : '已消失'}`,
            runCondition(claim)
          )
          return
        }
        const summary = liveItems.map((item) => {
          const latest = this.ports.store.get(item.child.id)
          return `${item.call.to}(${latest?.status === 'queued' ? '排队中' : '运行中'})`
        }).join('、')
        this.ports.note(
          sourceTaskId,
          `⏳ 等待 ${liveItems.length} 项只读调查（${summary}）：已 ${waited}`,
          runCondition(claim)
        )
      }
    }, {
      ...wait,
      monitor: singleTarget
        ? {
            manager: this.ports.monitorManager,
            identity: { taskId: sourceTaskId, runId: claim.runId },
            targetId: singleTarget.child.id,
            ...(singleInitialRunId ? { targetRunId: singleInitialRunId } : {}),
            ownerToken: claim.owner?.instance,
            deliveryObligation: true,
            onOpened: (id) => { singleMonitorId = id }
          }
        : {
            manager: this.ports.monitorManager,
            identity: { taskId: sourceTaskId, runId: claim.runId },
            targetId: `investigate-batch:${sourceTaskId}`,
            ownerToken: claim.owner?.instance
          }
    })
    if (exit === 'inactive' || !this.ports.isCurrentRun(claim)) return calls.map(() => null)
    // 被提前唤醒（在途派单终局失败要先行回灌）：不产出任何回执，调查子单不取消、不盖送达戳，
    // 由调用方记下子单 id，下一轮续等
    if (exit === 'woken' && wake) {
      wake?.onWoken?.()
      return calls.map(() => null)
    }
    for (const { index, child } of spawned) {
      const monitorId = singleTarget?.child.id === child.id ? singleMonitorId : undefined
      const boundRunId = monitorId ? this.ports.monitorManager.get(monitorId)?.target.runId : undefined
      const receiptFromSettled = (snap: Task): InvestigateReceipt => {
        const expected = this.ports.childVersionExpectation(snap)
        if (snap.status === 'done') {
          const text = snap.result?.trim()
          return text ? { kind: 'report', childId: child.id, text, runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
            : { kind: 'failed', childId: child.id, text: '调查任务已结束但没有返回文字', runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
        }
        return { kind: 'failed', childId: child.id, text: `调查任务 ${snap.status}：${snap.error ?? '无最终报告'}`, runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
      }
      // H1 / B3：settled 分支严格从等待裁决瞬间冻结的同一快照取正文、runId 与版本期望，且须与监测器已绑定的子运行一致
      if (exit === 'settled') {
        const cur = this.ports.store.get(child.id)
        const retryCancelled = monitorId ? this.ports.taskScopes.peek(child.id)?.cancelledRetries.get(monitorId) : undefined
        if (retryCancelled && cur && this.ports.store.matches(child.id, retryCancelled.expected)) {
          results[index] = {
            kind: 'failed',
            childId: child.id,
            text: `调查任务 ${cur.status}：${cur.error ?? '无最终报告'}`,
            runId: retryCancelled.originRunId,
            expected: retryCancelled.expected,
            ...(monitorId ? { monitorId } : {}),
            retryQueuedCancel: true
          }
          continue
        }
        const snap = settledSnapshots.get(child.id) ?? (() => {
          return cur && this.ports.isInvestigationSettled(cur) && (monitorId ? (boundRunId === undefined ? cur.runId === undefined : cur.runId === boundRunId) : true)
            ? { ...cur }
            : undefined
        })()
        if (!snap) {
          if (cur) {
            results[index] = { kind: 'failed', text: `调查任务已取消（子单 ${child.id} 已进入后续状态）` }
          } else {
            results[index] = { kind: 'failed', text: `调查任务已消失：${child.id}` }
          }
          continue
        }
        if (monitorId && boundRunId !== undefined && snap.runId !== boundRunId) {
          results[index] = null
          continue
        }
        results[index] = receiptFromSettled(snap)
        continue
      }
      const current = this.ports.store.get(child.id)
      if (!current) {
        if (exit === 'capped' && monitorId) this.ports.monitorManager.settleTarget(monitorId, 'lost', boundRunId)
        results[index] = { kind: 'failed', text: `调查任务已消失：${child.id}` }
        continue
      }
      // B3：capped 边界补记严格核验目标子运行身份（仅已绑定的原运行或经自动重试显式换绑的运行可补记，绝不反填独立换代运行）
      const sameInvestigationRun = current.parentTaskId === sourceTaskId && current.investigation === true && !current.delegateDeliveredAt
        && (monitorId ? boundRunId === current.runId : true)
      if (this.ports.isInvestigationSettled(current) && sameInvestigationRun) {
        if (exit === 'capped' && monitorId) {
          this.ports.monitorManager.settleTarget(monitorId, current.status === 'done' ? 'succeeded' : 'failed', current.runId)
        }
        results[index] = receiptFromSettled(current)
        continue
      }
      // 走到这里只会是触顶（子单仍在运行，或 failed 后还在自动重试退避里）：子单未被取消，结果由 followUp 的迟到调查回灌整篇送达
      results[index] = {
        kind: 'pending',
        childId: child.id,
        text: `等待已超过上限（${capLabel}），子单 ${child.id} 仍在运行、未被取消。`,
        ...(monitorId ? { monitorId } : {})
      }
    }
    return results
  }
}
