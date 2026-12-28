// 派单恢复的内存台账：交接票据、污点、换需求前的旧派单、本次运行的收编结果。
// 只存状态与直接基于状态的判定；收编、对账、提示各在相邻文件。
import type { DispatchAdoptionTrigger, DispatchLedger, DispatchRecord, DispatchRecoveryMode, RecoveryHandoffTicket } from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import type { AgentBackend } from '../backends/types'
import type { DelegateCall } from '../collab-types'
import type { RunClaim } from '../execution/identity'
import type { DispatchLedgerMutationResult, TaskExpectation, TaskStore } from '../store'
import type { ClaimWaiters } from './claim-waiters'

/** 恢复台账需要的宿主动作，每项都是单个动作 */
export interface RecoveryPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'transaction'>
  readonly claimWaiters: ClaimWaiters
  isShuttingDown(): boolean
  isCurrentRun(claim: RunClaim | undefined): boolean
  claimForRun(taskId: string, runId?: string): RunClaim | undefined
  /** 办公室、会议会话及其子单不参与派单身份 */
  isDispatchIdentityExempt(task: Task): boolean
  /** 任务是否为经 MCP 派单的领队；取不到后端时返回 undefined */
  isMcpLeader(task: Task, backend?: AgentBackend): boolean | undefined
  isChildTerminalSettled(child: Task): boolean
  hasPendingRetry(taskId: string): boolean
  autoRetryFromRunId(taskId: string): string | undefined
  mutateLedger(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts?: { notify?: boolean }
  ): DispatchLedgerMutationResult
  recordRecoveredSpawn(taskId: string, input: { childId: string; dispatchId: string; call: DelegateCall; mode: DispatchRecoveryMode }): boolean
  inFlightSpawn(dispatchId: string): Promise<Task | null> | undefined
  emitTaskUpdated(task: Task): void
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

/** 本次运行消费票据后的收编结果，供回合末再次扫编、重复派单对账、重装会话重建登记与连续失败的下一跳使用 */
export interface RunHandoff {
  runId: string
  trigger: DispatchAdoptionTrigger
  sourceRunIds: string[]
  committed: boolean
  consumedTicket?: RecoveryHandoffTicket
  takenChildIds: Set<string>
  adoptedDeliveredIds: Set<string>
  failedAdoptionReasons: Map<string, string>
  adoptedRecords: Array<{ dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }>
  manualCheckRecords: Array<{ dispatchId: string; childId?: string; worker?: string; reason: string }>
  abandonedBuildingRecords: Array<{ dispatchId: string; worker?: string; reason?: string }>
}

export interface RecoveryPreview {
  runId: string
  items: Map<string, { childId?: string; worker?: string }>
  reportedMissing: Set<string>
}

export class RecoveryState {
  /** 任务级：一次性恢复交接票据。跨运行保留，重启后消失 */
  readonly tickets = new Map<string, RecoveryHandoffTicket>()
  /** 任务级：领队 → 派单 → 污点原因。只在任务删除或关停时清，单次运行结束不得清 */
  readonly taints = new Map<string, Map<string, string>>()
  /** 任务级：任务 → 旧跨度 → 换需求时已存在的派单。只在任务删除或关停时清；
   *  记的是派单 id 而非时间，跨度指针写失败后仍能锁定旧交付，又不误伤之后新派到同一跨度的单 */
  readonly observeOnlySpans = new Map<string, Map<string, Set<string>>>()
  /** 运行级：意在开新跨度的运行 → 任务，与跨度指针是否写成功无关 */
  readonly newSpanIntentRuns = new Map<string, string>()
  /** 运行级：恢复提示里向领队预告「正在接手」的派单，用来补报实际没接住的 */
  readonly previews = new Map<string, RecoveryPreview>()
  /** 运行级：收编结果。失败路径要留到签发下一跳票据之后，因此不随 endRun 清 */
  readonly handoffs = new Map<string, RunHandoff>()

  /** P-2 任务级污点写入（独立于会话/earlySpawns/单 Run 清扫，只在 forget / shutdown 清理） */
  taint(leaderTaskId: string, dispatchId: string, reason: string): void {
    const cleanId = dispatchId.trim()
    if (!leaderTaskId || !cleanId) return
    let map = this.taints.get(leaderTaskId)
    if (!map) {
      map = new Map<string, string>()
      this.taints.set(leaderTaskId, map)
    }
    if (!map.has(cleanId)) map.set(cleanId, reason)
  }

  taintOf(leaderTaskId: string, dispatchId: string): string | undefined {
    return this.taints.get(leaderTaskId)?.get(dispatchId.trim())
  }

  /** P-2 在用户续聊/立即发送判定「意在开新跨度」时，把当时旧跨度名下已存在的 dispatchId 记入任务级表（不依赖时钟、与指针写是否成功无关） */
  markObserveOnly(
    taskId: string,
    prevSpanId: string | undefined,
    taskSnapshot: Task,
    childrenSnapshot: readonly Task[]
  ): void {
    const normalizedSpan = prevSpanId?.trim()
    if (!normalizedSpan) return
    let spanMap = this.observeOnlySpans.get(taskId)
    if (!spanMap) {
      spanMap = new Map()
      this.observeOnlySpans.set(taskId, spanMap)
    }
    let ids = spanMap.get(normalizedSpan)
    if (!ids) {
      ids = new Set()
      spanMap.set(normalizedSpan, ids)
    }
    const records = taskSnapshot.dispatchLedger?.records ?? []
    for (const rec of records) {
      if (rec.requestSpanId === normalizedSpan && rec.dispatchId) {
        ids.add(rec.dispatchId)
      }
    }
    for (const child of childrenSnapshot) {
      const did = child.dispatchId?.trim()
      if (!did) continue
      const linkedRec = records.find((r) => r.dispatchId === did)
      if (!linkedRec || linkedRec.requestSpanId === normalizedSpan) {
        ids.add(did)
      }
    }
  }

  /** 判断某条记录是否属于换需求前已受理的旧跨度交付（任务级事实，跨后继 Run 持续生效，不误伤换需求后同跨度新派的交付） */
  isObserveOnly(
    taskId: string,
    rec: Pick<DispatchRecord, 'dispatchId' | 'requestSpanId'>
  ): boolean {
    const spanSet = this.observeOnlySpans.get(taskId)?.get(rec.requestSpanId)
    return Boolean(spanSet && spanSet.has(rec.dispatchId))
  }

  /** P-2 恢复登记模式唯一判定函数（收编与恢复提示预览共用，避免双份逻辑漂移）：
   *  - 本 Run 意在开新跨度（与 requestSpanId 指针是否写成功无关）一律 observe；
   *  - 任务级 observeOnlySpans 中已登记的换需求前旧交付（跨后继 Run 延续，不误伤新派交付）一律 observe；
   *  - 历史上已被降为 observe 的记录绝不在后续重试中反向升级回 full；
   *  - 其余按领队当前 requestSpanId === rec.requestSpanId 判 full，否则 observe。 */
  adoptionMode(
    taskId: string,
    runId: string,
    leaderSpanId: string | undefined,
    rec: Pick<DispatchRecord, 'dispatchId' | 'requestSpanId' | 'adoptions'>
  ): DispatchRecoveryMode {
    if (this.newSpanIntentRuns.has(runId)) return 'observe'
    if (this.isObserveOnly(taskId, rec)) return 'observe'
    if (rec.adoptions?.some((a) => a.mode === 'observe')) return 'observe'
    const normalizedLeaderSpan = leaderSpanId?.trim()
    return normalizedLeaderSpan && normalizedLeaderSpan === rec.requestSpanId ? 'full' : 'observe'
  }

  /** 记录本 Run 发送前在恢复提示里预览声明为「正在接手」的派单，供实际收编后比对补报 */
  recordPreview(
    taskId: string,
    runId: string,
    adopted: ReadonlyArray<{ dispatchId: string; childId?: string; worker?: string }>
  ): void {
    if (!adopted.length) return
    let entry = this.previews.get(taskId)
    if (!entry || entry.runId !== runId) {
      entry = { runId, items: new Map(), reportedMissing: new Set() }
      this.previews.set(taskId, entry)
    }
    for (const item of adopted) {
      entry.items.set(item.dispatchId, {
        ...(item.childId ? { childId: item.childId } : {}),
        ...(item.worker ? { worker: item.worker } : {})
      })
    }
  }

  handoffOf(taskId: string, runId: string | undefined): RunHandoff | undefined {
    const handoff = this.handoffs.get(taskId)
    return handoff && handoff.runId === runId ? handoff : undefined
  }

  endRun(taskId: string, runId: string): void {
    this.newSpanIntentRuns.delete(runId)
    if (this.previews.get(taskId)?.runId === runId) this.previews.delete(taskId)
  }

  forget(taskId: string): void {
    this.tickets.delete(taskId)
    this.taints.delete(taskId)
    this.observeOnlySpans.delete(taskId)
    this.previews.delete(taskId)
    this.handoffs.delete(taskId)
    for (const [runId, owner] of this.newSpanIntentRuns) if (owner === taskId) this.newSpanIntentRuns.delete(runId)
  }

  clear(): void {
    this.tickets.clear()
    this.taints.clear()
    this.observeOnlySpans.clear()
    this.newSpanIntentRuns.clear()
    this.previews.clear()
    this.handoffs.clear()
  }
}
