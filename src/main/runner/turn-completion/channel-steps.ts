// TurnCoordinator 的调查、借调、咨询、脑内会议四个单步与各自的回合计数上限。
import { DEFAULT_MAX_BORROWS_PER_TASK } from '../../../shared/borrow'
import { DEFAULT_MAX_CONSULTS_PER_TASK, resolveConsultMode } from '../../../shared/consult'
import { DEFAULT_MAX_COUNCILS_PER_TASK } from '../../../shared/inner-council'
import { readTurnEndReason } from '../../backends/types'
import { MAX_TOTAL_ROUNDS } from '../../delegate'
import type { TurnCoordinatorPorts } from '../../execution/turn-coordinator'
import type { ChannelStepPorts } from './ports'
import type { TurnFrame, TurnState } from './turn-state'

type ChannelSteps = Required<Pick<TurnCoordinatorPorts,
  'hasPendingInvestigate' | 'hasPendingBorrow' | 'hasPendingConsult' | 'hasPendingCouncil'
  | 'runInvestigateStep' | 'runBorrowStep' | 'runConsultStep' | 'runCouncilStep'>>

export function createChannelSteps(
  ports: ChannelStepPorts,
  frame: TurnFrame,
  state: TurnState,
  canDelegateFor: (scanTexts: readonly string[]) => boolean
): ChannelSteps {
  const { taskId, session, claim, task, expected, runState, consultDepth, canCouncil, canBorrow, canInvestigate, canConsult } = frame

  const investigateLoopCap = Math.max(1, (ports.opts().delegateMaxTotalRounds ?? MAX_TOTAL_ROUNDS) + 1)
  const borrowLoopCap = Math.max(investigateLoopCap, (ports.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK) + 2)
  const councilLoopCap = Math.max(1, (ports.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK) + 1)
  const maxConsultLoopRounds = ports.hasConsultService()
    ? Math.max(ports.minConsultRounds, (ports.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK) + 1)
    : ports.minConsultRounds

  return {
    hasPendingInvestigate: () => canInvestigate && state.investigateTurns < investigateLoopCap && (runState.actions.investigates.length > 0 || state.parkedInvestigate !== null),
    hasPendingBorrow: () => canBorrow && state.borrowTurns < borrowLoopCap && runState.actions.borrows.length > 0,
    hasPendingConsult: () => canConsult && state.consultRounds < maxConsultLoopRounds && runState.actions.consults.length > 0,
    hasPendingCouncil: () => canCouncil && state.councilTurns < councilLoopCap && runState.actions.councils.length > 0,
    runInvestigateStep: async () => {
      if (!canInvestigate || state.investigateTurns >= investigateLoopCap) return { handled: false }
      if (!state.parkedInvestigate) {
        const queued = runState.actions.investigates.splice(0)
        if (!queued.length) return { handled: false }
        state.parkedInvestigate = { calls: queued, spawned: new Map() }
      }
      const parked = state.parkedInvestigate
      let woken = false
      try {
        const outcome = await ports.executeInvestigateCalls(taskId, session, parked.calls, task.parentTaskId ? 1 : 0, claim, {
          wakeIf: () => state.delegationSession?.hasSettledFailure() ?? false,
          onWoken: () => { woken = true },
          resume: parked.spawned.size ? parked.spawned : undefined,
          onSpawned: (ids) => { for (const [index, id] of ids) parked.spawned.set(index, id) }
        })
        if (!ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (woken) {
          ports.note(taskId, '⚡ 在途派单出现终局失败：暂停等待只读调查，失败单先行回灌；调查子单继续运行，结果稍后续等回灌', expected)
          return { handled: false }
        }
        if (!outcome.handled) return { handled: false }
        state.parkedInvestigate = null
        state.investigateTurns++
        return {
          handled: true,
          response: outcome.finalText,
          delegationText: outcome.scanTexts[0] ?? '',
          scanTexts: outcome.scanTexts
        }
      } catch (e) {
        const endReason = readTurnEndReason(e)
        if (!endReason && !ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!endReason && state.delegationSession?.hasChildren()) {
          state.delegationSession.syncTurnFeedback('')
          ports.note(taskId, `⚠ 调查结果回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
          return { handled: false, softFailed: true }
        }
        throw e
      }
    },
    runBorrowStep: async () => {
      if (!canBorrow || state.borrowTurns >= borrowLoopCap) return { handled: false }
      const calls = runState.actions.borrows.splice(0)
      if (!calls.length) return { handled: false }
      try {
        const outcome = await ports.executeBorrowCalls(taskId, session, calls, claim, state.delegationSession !== null || canDelegateFor([]))
        if (!ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        state.borrowTurns++
        if (outcome.abandoned) return { handled: false, abandoned: true }
        if (outcome.recheck) return { handled: false, recheck: true }
        if (!outcome.handled) return { handled: false }
        return {
          handled: true,
          response: outcome.response ?? '',
          delegationText: outcome.delegationText ?? '',
          scanTexts: [outcome.delegationText ?? '', outcome.response ?? '']
        }
      } catch (e) {
        const endReason = readTurnEndReason(e)
        if (!endReason && !ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!endReason && state.delegationSession?.hasChildren()) {
          state.delegationSession.syncTurnFeedback('')
          ports.note(taskId, `⚠ 编外借调回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
          return { handled: false, softFailed: true }
        }
        throw e
      }
    },
    runConsultStep: async () => {
      if (!canConsult || state.consultRounds >= maxConsultLoopRounds) return { handled: false }
      const calls = runState.actions.consults.splice(0)
      if (!calls.length) return { handled: false }
      const consultMode = resolveConsultMode({
        consultMode: ports.opts().consultMode,
        consultEnabled: ports.opts().consultEnabled
      })
      if (consultMode === 'off') {
        ports.note(taskId, '⚠ 专项咨询已在设置中关闭', expected)
        return { handled: false }
      }
      state.consultRounds++
      try {
        const outcome = await ports.executeConsultCalls(taskId, session, calls, consultMode, consultDepth, claim)
        if (!ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!outcome.handled) return { handled: false }
        return {
          handled: true,
          response: outcome.response,
          delegationText: outcome.delegationText,
          scanTexts: [outcome.delegationText, outcome.response]
        }
      } catch (e) {
        const endReason = readTurnEndReason(e)
        if (!endReason && !ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!endReason && state.delegationSession?.hasChildren()) {
          state.delegationSession.syncTurnFeedback('')
          ports.note(taskId, `⚠ 咨询回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
          return { handled: false, softFailed: true }
        }
        throw e
      }
    },
    runCouncilStep: async () => {
      if (!canCouncil || state.councilTurns >= councilLoopCap) return { handled: false }
      try {
        const councilTurn = await ports.resolvePendingCouncilsTurn(taskId, session, claim)
        if (!ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!councilTurn.handled) return { handled: false }
        state.councilTurns++
        return {
          handled: true,
          response: councilTurn.response ?? '',
          delegationText: councilTurn.delegationText ?? '',
          scanTexts: [councilTurn.delegationText ?? '', councilTurn.response ?? '']
        }
      } catch (e) {
        const endReason = readTurnEndReason(e)
        if (!endReason && !ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
        if (!endReason && state.delegationSession?.hasChildren()) {
          state.delegationSession.syncTurnFeedback('')
          ports.note(taskId, `⚠ 脑内会议纪要回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
          return { handled: false, softFailed: true }
        }
        throw e
      }
    }
  }
}
