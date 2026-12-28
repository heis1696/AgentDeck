// 委派循环：驱动会话直至领队不再派发。
import type { TaskExpectation } from '../store'
import { readTurnEndReason, type BackendSession, type BackendTurnResult } from '../backends/types'
import type { DelegationContext, DelegationOutcome } from './types'
import { createDelegationSession } from './session'

/**
 * 委派循环（兼容公开入口，smoke 直连消费签名冻结）：
 * 内部复用 createDelegationSession 状态对象，在 finally 中保证唯一一次 Git 集成收尾。
 */
export function runDelegationLoop(taskId: string, session: BackendSession, first: BackendTurnResult, ctx: DelegationContext): Promise<DelegationOutcome>
export function runDelegationLoop(taskId: string, session: BackendSession, first: BackendTurnResult, expected: TaskExpectation, ctx: DelegationContext): Promise<DelegationOutcome>
export async function runDelegationLoop(
  taskId: string,
  session: BackendSession,
  first: BackendTurnResult,
  expectedOrContext: TaskExpectation | DelegationContext,
  context?: DelegationContext
): Promise<DelegationOutcome> {
  const ctx = context ?? expectedOrContext as DelegationContext
  const { store, pushEvent } = ctx
  const observed = context ? undefined : store.get(taskId)
  const expected: TaskExpectation = context ? expectedOrContext as TaskExpectation
    : { status: 'running', runId: observed?.runId, executionOwner: observed?.executionOwner }
  const active = () => store.matches(taskId, expected)
  const abandoned = (): DelegationOutcome => ({ rounds: 0, children: [], finalText: '', scanTexts: [] })
  const note = (text: string) => {
    if (!active()) return
    const full = store.appendEvent(taskId, { ts: Date.now(), kind: 'status' as const, text }, expected)
    if (full) pushEvent(taskId, full)
  }

  const dlg = await createDelegationSession(taskId, session, expected, ctx)
  if (!dlg) return abandoned()

  let scanTexts: string[] = [first.delegationText ?? '', first.response]
  let finalResponse = first.response
  let loopAbandoned = false

  try {
    for (;;) {
      if (!active()) { loopAbandoned = true; return abandoned() }
      dlg.syncTurnFeedback(finalResponse)
      const adopted = await dlg.adoptTurn(scanTexts, finalResponse)
      if (adopted.abandoned || !active()) { loopAbandoned = true; return abandoned() }
      if (adopted.bailed) {
        if (adopted.turnOutput) {
          finalResponse = adopted.turnOutput.response
          scanTexts = adopted.turnOutput.scanTexts
        }
        break
      }
      if (adopted.budgetTailHandled) {
        if (adopted.turnOutput) {
          finalResponse = adopted.turnOutput.response
          scanTexts = adopted.turnOutput.scanTexts
        }
        break
      }
      if (adopted.adoptedCount === 0) {
        if (adopted.hasRejections) {
          const rej = await dlg.deliverRejections()
          if (rej.abandoned || !active()) { loopAbandoned = true; return abandoned() }
          if (rej.handled) {
            finalResponse = rej.response ?? finalResponse
            scanTexts = rej.scanTexts ?? [rej.delegationText ?? '', finalResponse]
            continue
          }
        }
        if (!adopted.hadDelegateIntent) {
          try {
            const councilTurn = await ctx.resolvePendingCouncils?.()
            if (councilTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(councilTurn.response ?? '')
              scanTexts = [councilTurn.delegationText ?? '', councilTurn.response ?? '']
              finalResponse = councilTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 脑内会议纪要回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
          try {
            const consultTurn = await ctx.resolvePendingConsults?.()
            if (consultTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(consultTurn.response ?? '')
              scanTexts = [consultTurn.delegationText ?? '', consultTurn.response ?? '']
              finalResponse = consultTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 咨询回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
          try {
            const investigateTurn = await ctx.resolvePendingInvestigates?.()
            if (investigateTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(investigateTurn.response ?? '')
              scanTexts = [investigateTurn.delegationText ?? '', investigateTurn.response ?? '']
              finalResponse = investigateTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 调查结果回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
        }
        if (!dlg.hasPendingChildren()) break
      }
      const waitRes = await dlg.waitAndDeliver()
      if (waitRes.abandoned || !active()) { loopAbandoned = true; return abandoned() }
      if (waitRes.halted) break
      if (waitRes.handled) {
        finalResponse = waitRes.response ?? finalResponse
        scanTexts = waitRes.scanTexts ?? [waitRes.delegationText ?? '', finalResponse]
      }
    }
  } finally {
    if (!loopAbandoned && !dlg.state.finalized && active()) {
      await dlg.finalize(finalResponse, scanTexts)
    }
  }
  if (loopAbandoned || dlg.state.abandoned || !active()) return abandoned()
  return dlg.finalize(finalResponse, scanTexts)
}
