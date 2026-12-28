import { openTurnSettleMonitor } from '../../execution/turn-settle-monitor'
import type { BackendSessionEvents, TurnMonitorController, TurnMonitorRequest } from '../types'
import type { ZcodeMonitorState } from './types'

/** 回合裁决上限：send 之后服务端静默此时长仍不给终态的兜底（测试用 AGENTDECK_TURN_CAP_MS 缩短）。
 *  按「静默」计而不是按回合总时长——回合期间每条事件都会重置它（见 settleCapRenewers）。 */
export function turnSettleCapMs(): number {
  const env = Number(process.env.AGENTDECK_TURN_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 30 * 60 * 1000
}

/** 创建回合静默监测状态（send / 后台回调回合双句柄唯一归属本模块） */
export function createZcodeMonitorState(getChannel: () => BackendSessionEvents): ZcodeMonitorState {
  /** M6 回合静默判停统一监测句柄：send / 后台回调回合均交权给 MonitorManager('turn')，彻底移除手写定时器与双裁决者。
   *  仅接收有归属的协议消息（attributed-message / tool-phase），无关遥测（如 process/resourceSample）仅记心跳绝不续命（I03/I05）。 */
  const state: ZcodeMonitorState = {
    sendTurnMonitor: undefined,
    callbackTurnMonitor: undefined,
    startTurnMonitor: (request: TurnMonitorRequest): TurnMonitorController =>
      getChannel()?.onTurnMonitorStart?.(request) ?? openTurnSettleMonitor(request, { hostInstanceId: 'zcode-turn-local' }),
    noteTurnActivity: (evidenceKind: 'attributed-message' | 'tool-phase' = 'attributed-message', detail?: string) => {
      state.sendTurnMonitor?.noteActivity(evidenceKind, detail)
      state.callbackTurnMonitor?.noteActivity(evidenceKind, detail)
    },
    noteTurnHeartbeat: (detail?: string) => {
      state.sendTurnMonitor?.noteHeartbeat(detail)
      state.callbackTurnMonitor?.noteHeartbeat(detail)
    },
    /** 释放回调回合静默监测器 */
    clearCallbackCap: (
      outcome: 'settled' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      const mon = state.callbackTurnMonitor
      state.callbackTurnMonitor = undefined
      mon?.finish(outcome, releaseReason)
    }
  }
  return state
}
