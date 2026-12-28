import type { TurnMonitorController } from '../types'
import { turnSettleCapMs } from './monitor'
import type { ZcodeTurnContext } from './types'

/** CLI 自己发起的回调回合：重置回合段状态、按回合上限单独兜底（回调没有 send promise 可挂） */
export function startCallbackTurn(ctx: ZcodeTurnContext): void {
  const { bg, context, monitor, turn } = ctx
  bg.clearBgWaitTimers('settled')
  turn.closeTurn(turn.liveTurnId)
  bg.lastBgTerminalAt = 0
  turn.lastTurnEnd = null
  turn.currentText = ''
  turn.lastSegment = ''
  turn.lastTurnError = ''
  turn.textOverflowed = false
  context.resetContextTurnState()
  bg.resetBgStartHints()
  turn.turnInFlight = true
  turn.turnActive = true
  turn.channel()?.onBackgroundWait?.(null)
  turn.emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
  const capMs = turnSettleCapMs()
  // M6：回调回合静默判停交权给统一 MonitorManager('turn')，仅被有归属回合协议消息续命，绝不被资源采样续命
  monitor.clearCallbackCap('released', 'superseded')
  let callbackEnded = false
  let nextCallbackMonitor: TurnMonitorController | undefined
  nextCallbackMonitor = monitor.startTurnMonitor({
    scope: 'zcode-callback',
    idleMs: capMs,
    onTimeout: () => {
      callbackEnded = true
      if (monitor.callbackTurnMonitor === nextCallbackMonitor) monitor.callbackTurnMonitor = undefined
      if (!turn.turnInFlight || turn.lastTurnEnd || bg.waitingBg) return
      const budget = capMs >= 120_000 ? `${Math.round(capMs / 60000)} 分钟` : `${Math.round(capMs / 1000)} 秒`
      const failed = {
        response: turn.currentText,
        ok: false,
        error: `后台回调回合超时（${budget}无事件）未结束`,
        delegationText: turn.delegationScanAccum || undefined
      }
      // 记下本段终态：之后迟到的 turn.completed 会被去重挡住，不会再收尾一次
      turn.lastTurnEnd = failed
      ctx.finalizeLogicalTurn(failed)
    },
    onReleased: (reason) => {
      if (reason === 'shutdown') return
      callbackEnded = true
      if (monitor.callbackTurnMonitor === nextCallbackMonitor) monitor.callbackTurnMonitor = undefined
      if (!turn.turnInFlight || turn.lastTurnEnd || bg.waitingBg) return
      const failed = {
        response: turn.currentText,
        ok: false,
        error: '后台回调回合监测已释放',
        delegationText: turn.delegationScanAccum || undefined
      }
      turn.lastTurnEnd = failed
      ctx.finalizeLogicalTurn(failed)
    }
  })
  if (!callbackEnded && turn.turnInFlight && !turn.lastTurnEnd && !bg.waitingBg) {
    monitor.callbackTurnMonitor = nextCallbackMonitor
  }
}
