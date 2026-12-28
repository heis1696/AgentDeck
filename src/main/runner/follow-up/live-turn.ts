// 内存会话健在时直接续聊；连接已死且无副作用时转入重建。
import { isSessionInvalidError } from '../../session-errors'
import { readTurnEndReason, turnErrorWithReason, type BackendSession, type BackendTurnResult } from '../../backends/types'
import { runIdentity, TURN_ISOLATION_REQUIRED } from '../../execution/identity'
import type { ThinkingLevel } from '../../../shared/types'
import { isBackgroundWaitEnd, SESSION_DEAD_RE } from '../session-end'
import type { LateDelivery } from './late-delivery'
import type { LiveTurnPorts } from './ports'
import type { AbortIfInactive, ClaimedFollowUp, FailFollowUp, FollowUpTurnResult } from './state'

export async function runLiveTurn(
  ports: LiveTurnPorts,
  follow: ClaimedFollowUp,
  turn: { abortIfInactive: AbortIfInactive; late: LateDelivery; thinking: ThinkingLevel | undefined; failFollowUp: FailFollowUp },
  installed: BackendSession,
  resume: () => Promise<FollowUpTurnResult>
): Promise<FollowUpTurnResult> {
  const { taskId, task, opts, backend, hostCtx, wantsHandoff, claim } = follow
  const { abortIfInactive, late, failFollowUp } = turn
  let liveSession: BackendSession | undefined = installed
  let initialTurnResult: BackendTurnResult | null = null
  try {
    // 同 runTurn 开头：归属与会议守卫拆开裁决（会议中途被停止必须显式收口）
    const beforeLiveAbort = await abortIfInactive()
    if (beforeLiveAbort) return beforeLiveAbort
    ports.runScopes.of(taskId, claim.runId).meetingTurn = opts?.meetingTurn === true
    // 常驻会话（如 zcode）续聊复用既有 MCP Token 并重绑到本次新 Run
    if (hostCtx.transport === 'mcp') {
      ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '重绑本地 MCP 委派端点' })
      const mcpRace = await ports.raceFollowUpPrep(claim, ports.prepareMcpEndpoint(taskId, claim, backend, 'rebind'))
      if (!mcpRace.ok) return { ok: false, error: '回合已失效' }
      const afterMcpAbort = await abortIfInactive()
      if (afterMcpAbort) return afterMcpAbort
    }
    // P-2 #2：同 claim 重绑后若已提交收编，确保尚未被委派循环取走的收编单在台账内
    ports.dispatchRecovery.rehydrateAdoptedSpawnsForRun(taskId, claim)
    // 收窄 SESSION_DEAD_RE 捕获边界：仅覆盖首条用户追问投递（且要求零副作用才允许降级 resume 重建）；
    // B4：把同步复验/领证/组包延迟到 sendTurnInternal 真正调用后端前零 await 执行。
    const r = await ports.sendTurnInternal(taskId, liveSession, () => late.prepareLateDeliveryAndOutbound(), claim, {
      ...(turn.thinking ? { thinking: turn.thinking } : {}),
      skipFamilyNotesDelta: true,
      allowDisconnectRecovery: false
    })
    if (ports.shuttingDown || !ports.isCurrentRun(claim)) {
      late.release()
      return { ok: false, error: '回合已失效' }
    }
    if (!r.ok) {
      late.release()
      const msg = r.error || '续聊回合失败'
      if (r.hadSideEffects) {
        await failFollowUp(msg, r.endReason)
        return { ok: false, error: msg }
      }
      throw turnErrorWithReason(msg, r.endReason)
    }
    initialTurnResult = r
  } catch (e) {
    late.release()
    const msg = e instanceof Error ? e.message : String(e)
    if (ports.shuttingDown || !ports.isCurrentRun(claim)) return { ok: false, error: msg }
    const endReason = readTurnEndReason(e)
    if (isBackgroundWaitEnd(endReason) || (!SESSION_DEAD_RE.test(msg) && msg !== TURN_ISOLATION_REQUIRED)) {
      const sessionKept = await failFollowUp(msg, endReason)
      return { ok: false, error: msg, ...(!sessionKept && isSessionInvalidError(msg) ? { sessionInvalid: true } : {}) }
    }
    // 后端连接已死（进程退出/管道断开，且本回合未产生工具/输出副作用）：丢弃内存会话，走下方 resume 重建
    await ports.closeSession(taskId, runIdentity(claim), true)
    const afterFallbackCloseAbort = await abortIfInactive()
    if (afterFallbackCloseAbort) return afterFallbackCloseAbort
    liveSession = undefined
  }
  if (initialTurnResult) {
    try {
      // P-2：常驻会话续聊若首轮未触发 MCP 工具，在进入 completeTurn 前提交恢复收编（幂等）
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      late.acknowledgeRecovery()
      const activeSession = ports.kernel.sessionOf(taskId) ?? liveSession!
      const finalText = await ports.completeTurn(taskId, activeSession, initialTurnResult, claim, opts?.consultDepth ?? 0, opts?.meetingTurn === true, wantsHandoff)
      if (!ports.store.matches(taskId, runIdentity(claim, { status: 'done' }))) return { ok: false, error: '回合已失效' }
      if (ports.opts().notify) ports.notify(task, '完成', finalText)
      return opts?.collectFinal ? { ok: true, finalText } : { ok: true }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (ports.shuttingDown || !ports.isCurrentRun(claim)) return { ok: false, error: msg }
      await failFollowUp(msg, readTurnEndReason(e))
      return { ok: false, error: msg }
    }
  }
  return await resume()
}
