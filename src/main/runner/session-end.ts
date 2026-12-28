// 回合结束原因与后端连接失效的判定。
import type { BackendTurnEndReason } from '../backends/types'

/** 后端连接已死的特征：命中后丢弃内存会话、降级 resume 重建（不再需要重启应用） */
export const SESSION_DEAD_RE = /连接已关闭|进程退出|EPIPE|ENOTCONN|ECONNRESET|ECONNREFUSED|disconnected/i
// 远端会话失效判定共用 session-errors.isSessionInvalidError（404 需明确会话语境；503/429/模型 404/超时等临时错误绝不判失效）

/** 后台等待触顶或监测降级：后台任务可能仍在跑，会话须保留 */
export function isBackgroundWaitEnd(endReason: BackendTurnEndReason | undefined): boolean {
  return endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
}
