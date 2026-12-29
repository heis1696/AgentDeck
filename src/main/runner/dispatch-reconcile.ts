// 重复派单对账：恢复期间领队重发同一条指令时，决定沿用旧单、拒绝还是新建。
import { effectiveDelegateOwner, effectiveDispatchRecordOwner, type DispatchRecord } from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import type { DelegateCall } from '../collab-types'
import { dispatchDigest, type DispatchDeliveryMatch } from '../dispatch-delivery'
import type { OwnershipDispatchReconcileResult } from '../execution/child-spawner'
import { runCondition, type RunClaim } from '../execution/identity'
import { WORKTREE_ADD_MAX_TIMEOUT_MS } from '../git'
import type { ClaimInvalidation } from './claim-waiters'
import { recordAdoptOutcome, tryAdoptSingleRecord, type RecoveryContext } from './dispatch-adoption'
import type { RecoveryPorts } from './recovery-state'

/** P-2 交接期对账等待旧在途建单结算的独立超时上限（复用建树总时限常量 WORKTREE_ADD_MAX_TIMEOUT_MS，允许测试注入） */
export const RECONCILE_OLD_SPAWN_TIMEOUT_MS = WORKTREE_ADD_MAX_TIMEOUT_MS
let reconcileOldSpawnTimeoutMsOverride: number | null = null
export function setReconcileOldSpawnTimeoutForTest(ms: number | null | undefined): void {
  reconcileOldSpawnTimeoutMsOverride = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null
}

interface ReconcileContext extends RecoveryContext {
  ensureRecoveryAdoptedForRun(taskId: string, claim: RunClaim): void
}

/** P-2 有界且响应失权与关机的旧建单等待：计时器必须清理且 unref，不得拖住进程退出 */
function awaitOldSpawnWithBounds(
  ports: RecoveryPorts,
  claim: RunClaim,
  oldPromise: Promise<Task | null>,
  isActive: () => boolean
): Promise<'settled' | 'timeout' | 'inactive'> {
  if (ports.isShuttingDown() || !ports.isCurrentRun(claim) || !isActive()) return Promise.resolve('inactive')
  const timeoutMs = reconcileOldSpawnTimeoutMsOverride ?? RECONCILE_OLD_SPAWN_TIMEOUT_MS
  return new Promise<'settled' | 'timeout' | 'inactive'>((resolve) => {
    let done = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setInterval> | undefined
    let unregister: (() => void) | undefined
    const onInvalidated = (reason: ClaimInvalidation) => {
      if (reason === 'shutdown' || ports.isShuttingDown() || !ports.isCurrentRun(claim) || !isActive()) finish('inactive')
    }
    const cleanup = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
      unregister?.()
    }
    const finish = (outcome: 'settled' | 'timeout' | 'inactive') => {
      if (done) return
      done = true
      cleanup()
      resolve(outcome)
    }
    unregister = ports.claimWaiters.add(claim.runId, onInvalidated)
    timeoutTimer = setTimeout(() => finish('timeout'), timeoutMs)
    timeoutTimer.unref?.()
    const pollIntervalMs = Math.min(50, Math.max(10, Math.floor(timeoutMs / 2)))
    pollTimer = setInterval(() => onInvalidated('invalidated'), pollIntervalMs)
    pollTimer.unref?.()
    void Promise.resolve(oldPromise).then(() => finish('settled'), () => finish('settled'))
    // 注册完成后复验一次，关掉注册前一瞬失权或关机的窗口
    if (ports.isShuttingDown() || !ports.isCurrentRun(claim) || !isActive()) finish('inactive')
  })
}

/**
 * P-2 所有权域去重与「先重发后收编」竞态对账（ChildSpawner 经端口调用，仅 MCP 通道）：
 * 1) 若本 Run 尚未完成首次收编，先同步提交收编；
 * 2) 凡属意在开新跨度的 Run（即使指针写失败）或记录位于任务级 observeOnlySpans（换需求前旧交付），一律禁用去重复用与旧跨度同键对账；
 * 3) 命中同跨度、同 requestKey、owner === 本 Run 的非取消 linked 记录 → 返回既有身份（deduplicated + adopted）；
 * 4) 仅在当前恢复所有权域（存在本 Run 的 收编结果 且有效 owner 属于 sourceRunIds 或本 Run）内：
 *    - 同跨度同键存在已隔离（isolated）记录 → 具名拒单，不降为 proceed_new；
 *    - 域外的历史隔离记录不阻断新派，仅写一条时间线注记提示待核对旧单；
 * 5) 若本 Run 持有恢复交接，来源 Run 名下同键仍有 linked 记录 → 重试一次收编，成功即复用，仍失败或隔离则具名拒单（不得降为 proceed_new）；
 * 6) 若来源 Run 名下同键仍有未结算 accepted 记录：
 *    - 经 dispatchId → Promise 索引取旧建单 Promise，有界且响应失权/关机地等待其结算后重核 shuttingDown 与 claim 并重跑单条收编；
 *    - 超时或取不到 Promise 证据不足时具名拒单（含旧 dispatchId），绝不新建。
 */
export async function reconcileOwnershipDispatch(recovery: ReconcileContext, input: {
  taskId: string
  runId: string
  requestSpanId: string
  requestKey: string
  delivery?: DispatchDeliveryMatch
  call: DelegateCall
  isActive: () => boolean
}): Promise<OwnershipDispatchReconcileResult> {
  const { state, ports } = recovery
  const claim = ports.claimForRun(input.taskId, input.runId)
  if (ports.isShuttingDown() || !claim || !ports.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
  recovery.ensureRecoveryAdoptedForRun(input.taskId, claim)

  // P-2 #1：本 Run 意在开新跨度时，即使 requestSpanId 指针写失败，也绝不把旧跨度记录当重试复用
  if (state.newSpanIntentRuns.has(input.runId)) {
    const currentSpan = ports.store.get(input.taskId)?.dispatchLedger?.spans.find((span) => span.id === input.requestSpanId)
    return { kind: 'proceed_new', ...(currentSpan?.openedRunId !== input.runId ? { unpersistedRequirement: true } : {}) }
  }

  const matches = (rec: DispatchRecord): boolean => {
    if (rec.requestSpanId !== input.requestSpanId || state.isObserveOnly(input.taskId, rec)) return false
    if (input.delivery?.deliveryId !== undefined) {
      return rec.deliveryId === input.delivery.deliveryId && rec.payloadFingerprint === input.delivery.payloadFingerprint
    }
    if (rec.deliveryId !== undefined) {
      const fingerprint = input.delivery?.payloadFingerprint
      if (rec.deliveryExplicit || !fingerprint) return false
      // 跨度指针写入失败时按首派 Run 隔离新需求。仅当前恢复域内的同需求可核对该凭证。
      return rec.payloadFingerprint === fingerprint ||
        rec.payloadFingerprint === dispatchDigest([fingerprint, rec.originRunId])
    }
    // Old records contain only the semantic key and a subset of the effective parameters.
    const call = input.call
    return rec.requestKey === input.requestKey && rec.taskType === call.taskType
      && !call.background && !call.thinking && !call.summary && !call.sparse && !call.attachments?.length
      && !call.leaderWriteScope?.length && !call.writeScope?.length && !rec.writeScope?.length
  }

  const findAdoptedLinkedMatch = (): OwnershipDispatchReconcileResult | null => {
    const leader = ports.store.get(input.taskId)
    const records = leader?.dispatchLedger?.records ?? []
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i]
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      if (!matches(rec) || state.taintOf(input.taskId, rec.dispatchId)) continue
      if (rec.isolated !== undefined) continue
      if (effectiveDispatchRecordOwner(rec) !== input.runId) continue
      if (rec.originRunId === input.runId && !(rec.adoptions?.length)) continue
      if (rec.adoptions?.some((a) => a.mode === 'observe')) continue
      if (rec.state !== 'linked' || !rec.childTaskId) continue
      const child = ports.store.get(rec.childTaskId)
      if (!child || child.parentTaskId !== input.taskId || child.status === 'cancelled') continue
      if (effectiveDelegateOwner(child) !== input.runId) continue
      return {
        kind: 'adopted_existing',
        child,
        dispatchId: rec.dispatchId,
        requestSpanId: rec.requestSpanId,
        alreadyDelivered: Boolean(child.delegateDeliveredAt)
      }
    }
    return null
  }

  const directHit = findAdoptedLinkedMatch()
  if (directHit) return directHit

  const leader = ports.store.get(input.taskId)
  const records = leader?.dispatchLedger?.records ?? []
  const currentTaint = records.find((rec) => matches(rec) && effectiveDispatchRecordOwner(rec) === input.runId
    && state.taintOf(input.taskId, rec.dispatchId))
  if (currentTaint) {
    return { kind: 'reject', reason: `旧派单 ${currentTaint.dispatchId} 的执行证据待核对，拒绝重复建单` }
  }
  const handoff = state.handoffs.get(input.taskId)
  const activeHandoff = handoff && handoff.runId === input.runId ? handoff : undefined

  // 区分当前恢复所有权域内与域外的同跨度同键已隔离记录（排除换需求前旧跨度记录）：
  // 域内隔离记录具名拒单；域外隔离记录（如上一 Run 正常结束、宿主重启后无交接）不阻断新派，仅写时间线注记。
  let inDomainIsolated: DispatchRecord | undefined
  let outOfDomainIsolated: DispatchRecord | undefined
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.channel !== 'mcp' || rec.protectable !== true) continue
    if (!matches(rec)) continue
    if (rec.isolated === undefined) continue
    const owner = effectiveDispatchRecordOwner(rec) ?? ''
    if (activeHandoff && (activeHandoff.sourceRunIds.includes(owner) || owner === input.runId)) {
      if (!inDomainIsolated) inDomainIsolated = rec
    } else if (!outOfDomainIsolated) {
      outOfDomainIsolated = rec
    }
  }

  const noteOutOfDomainIsolatedIfAny = () => {
    if (!outOfDomainIsolated?.isolated) return
    try {
      ports.note(
        input.taskId,
        `ℹ 提示：历史同指令派单 ${outOfDomainIsolated.dispatchId} 曾被隔离待人工核对（${outOfDomainIsolated.isolated.reason}）；不在当前恢复所有权域内，继续按新派处理`,
        runCondition(claim)
      )
    } catch {}
  }

  if (!activeHandoff) {
    noteOutOfDomainIsolatedIfAny()
    return { kind: 'proceed_new' }
  }

  if (inDomainIsolated?.isolated) {
    return {
      kind: 'reject',
      reason: `旧派单 ${inDomainIsolated.dispatchId} 已隔离待人工核对（${inDomainIsolated.isolated.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
    }
  }

  // P-2 #3：同键对账纳入来源 Run 名下的 linked 记录——先重试一次收编，成功即复用，
  // 仍失败或隔离则具名拒单（含旧 dispatchId 与处置建议），不得降为 proceed_new
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.channel !== 'mcp' || rec.protectable !== true) continue
    if (!matches(rec)) continue
    if (rec.state !== 'linked') continue
    if (!activeHandoff.sourceRunIds.includes(effectiveDispatchRecordOwner(rec) ?? '')) continue

    const retryOutcome = tryAdoptSingleRecord(recovery, input.taskId, claim, rec.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
    if (ports.isShuttingDown() || !ports.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
    recordAdoptOutcome(activeHandoff, retryOutcome)
    if (retryOutcome.kind === 'adopted_active' || retryOutcome.kind === 'adopted_delivered') {
      const adoptedHit = findAdoptedLinkedMatch()
      if (adoptedHit) return adoptedHit
    }
    if (retryOutcome.kind === 'manual_check') {
      return {
        kind: 'reject',
        reason: `旧派单 ${rec.dispatchId} 已隔离待人工核对（${retryOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
      }
    }
    if (retryOutcome.kind === 'transfer_failed') {
      return {
        kind: 'reject',
        reason: `旧派单 ${rec.dispatchId} 收编转移失败（${retryOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
      }
    }
    if (retryOutcome.kind === 'skip') {
      const concurrentHit = findAdoptedLinkedMatch()
      if (concurrentHit) return concurrentHit
      // 明确不可复用（子单已取消、不受保护按现行语义应新派等）：继续检查更早记录或允许新派
      continue
    }
    // abandoned_building（子单仍在建单门禁中）继续检查或由旧建单失活收口
  }

  const latestRecords = ports.store.get(input.taskId)?.dispatchLedger?.records ?? []
  const unsettled = latestRecords.find((rec) =>
    rec.channel === 'mcp'
    && rec.protectable === true
    && matches(rec)
    && rec.state === 'accepted'
    && activeHandoff.sourceRunIds.includes(effectiveDispatchRecordOwner(rec) ?? '')
  )
  if (!unsettled) {
    noteOutOfDomainIsolatedIfAny()
    return { kind: 'proceed_new' }
  }

  const oldPromise = ports.inFlightSpawn(unsettled.dispatchId)
  if (oldPromise) {
    const waitStatus = await awaitOldSpawnWithBounds(ports, claim, oldPromise, input.isActive)
    if (waitStatus === 'inactive' || ports.isShuttingDown() || !ports.isCurrentRun(claim) || !input.isActive()) {
      return { kind: 'inactive' }
    }
    if (waitStatus === 'timeout') {
      return {
        kind: 'reject',
        reason: `等待旧派单 ${unsettled.dispatchId} 结算超时，为防重复建单拒绝新建；请稍后核对状态、原单追问或改写指令`
      }
    }
    const afterWaitOutcome = tryAdoptSingleRecord(recovery, input.taskId, claim, unsettled.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
    if (ports.isShuttingDown() || !ports.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
    recordAdoptOutcome(activeHandoff, afterWaitOutcome)
    const afterWaitHit = findAdoptedLinkedMatch()
    if (afterWaitHit) return afterWaitHit
    if (afterWaitOutcome.kind === 'transfer_failed') {
      return {
        kind: 'reject',
        reason: `旧派单 ${unsettled.dispatchId} 结算后收编转移失败（${afterWaitOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
      }
    }
    if (afterWaitOutcome.kind === 'manual_check') {
      return {
        kind: 'reject',
        reason: `旧派单 ${unsettled.dispatchId} 已隔离待人工核对（${afterWaitOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
      }
    }
    const refreshedRec = ports.store.get(input.taskId)?.dispatchLedger?.records.find((r) => r.dispatchId === unsettled.dispatchId)
    if (!refreshedRec || refreshedRec.state === 'abandoned' || refreshedRec.state === 'build_failed' || afterWaitOutcome.kind === 'skip') {
      noteOutOfDomainIsolatedIfAny()
      return { kind: 'proceed_new' }
    }
    return {
      kind: 'reject',
      reason: `旧派单 ${unsettled.dispatchId} 仍在对账或已隔离（状态：${refreshedRec.isolated ? 'isolated' : refreshedRec.state}），为防重复建单拒绝新建；请稍后核对、原单追问或改写指令`
    }
  }

  // 取不到旧 Promise 但账仍为 accepted：反查子单与关联状态；证据不足具名拒单不新建
  const repairOutcome = tryAdoptSingleRecord(recovery, input.taskId, claim, unsettled.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
  if (ports.isShuttingDown() || !ports.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
  recordAdoptOutcome(activeHandoff, repairOutcome)
  const repairedHit = findAdoptedLinkedMatch()
  if (repairedHit) return repairedHit
  if (repairOutcome.kind === 'transfer_failed') {
    return {
      kind: 'reject',
      reason: `旧派单 ${unsettled.dispatchId} 收编转移失败（${repairOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
    }
  }
  if (repairOutcome.kind === 'manual_check') {
    return {
      kind: 'reject',
      reason: `旧派单 ${unsettled.dispatchId} 已隔离待人工核对（${repairOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
    }
  }
  const recAfterRepair = ports.store.get(input.taskId)?.dispatchLedger?.records.find((r) => r.dispatchId === unsettled.dispatchId)
  if (!recAfterRepair || recAfterRepair.state === 'abandoned' || recAfterRepair.state === 'build_failed' || repairOutcome.kind === 'skip') {
    noteOutOfDomainIsolatedIfAny()
    return { kind: 'proceed_new' }
  }
  return {
    kind: 'reject',
    reason: `旧派单 ${unsettled.dispatchId} 尚未结算且无在途建单句柄，证据不足拒绝重复新建；请稍后原单追问或改写指令`
  }
}
