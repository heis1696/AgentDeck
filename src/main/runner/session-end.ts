// 回合结束原因与后端连接失效的判定。
import { TURN_ISOLATION_REQUIRED } from '../execution/identity'
import { canReplayTurn, type BackendTurnEndReason, type BackendTurnResult } from '../backends/types'

/** 后端连接已死的特征：仅用于判断断链，不能证明可重发 */
export const SESSION_DEAD_RE = /连接已关闭|进程已?退出|Pi 会话已关闭|OpenCode session is closed|EPIPE|ENOTCONN|ECONNRESET|ECONNREFUSED|disconnected/i
// 远端会话失效判定共用 session-errors.isSessionInvalidError（404 需明确会话语境；503/429/模型 404/超时等临时错误绝不判失效）

/** 后台等待触顶或监测降级：后台任务可能仍在跑，会话须保留 */
export function isBackgroundWaitEnd(endReason: BackendTurnEndReason | undefined): boolean {
  return endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
}

/** 断链和未受理必须同时有证据。正文、工具及后台等待均优先于传输标记。 */
export function canRecoverDisconnect(result: BackendTurnResult & { hadSideEffects?: boolean }): boolean {
  return !result.ok && canReplayTurn(result) && !result.hadSideEffects && !result.response?.trim() &&
    !result.delegationText?.trim() && !isBackgroundWaitEnd(result.endReason) &&
    (result.error === TURN_ISOLATION_REQUIRED || SESSION_DEAD_RE.test(result.error ?? ''))
}
