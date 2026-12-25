import type { TaskEvent } from '../../../shared/types'

// Codex 的非终态 error 和 Pi / 宿主的退避提示使用不同的事件类型。
// permission.error、session.error 和「自动重试失败」等真实失败不参与恢复推断。
export function isRetryNotice(event: TaskEvent): boolean {
  const text = event.text ?? ''
  if (event.kind === 'status') return /^(?:⟳ .*自动重试 \d+\/\d+|Pi 正在自动重试|Reconnecting\b)/i.test(text)
  return event.kind === 'error' && event.type !== 'permission.error' && event.type !== 'session.error'
    && /\b(?:reconnecting|retrying|will retry|stream disconnected|connection reset|ECONNRESET)\b|正在重连|断线重试|重试中/i.test(text)
}

export function isRetryProgress(event: TaskEvent): boolean {
  if (event.kind === 'text') return Boolean(event.text?.trim())
  if (event.kind === 'tool') {
    const data = event.data as { phase?: string; ok?: boolean } | undefined
    return data?.ok !== false && Boolean(event.text?.trim() || data?.phase === 'started' || data?.phase === 'result')
  }
  return event.kind === 'status' && event.text === 'Pi 自动重试成功，继续执行'
}

// 普通 CLI 用宿主批次 ID，会议执行另有明确的 Run / Turn 戳。
function turnId(event: TaskEvent) {
  return event.execution?.turnId ?? event.eventId?.match(/^agentdeck:batch:(.+):\d+$/)?.[1]
}

export function sameRetryScope(notice: TaskEvent, event: TaskEvent): boolean {
  if (notice.execution && event.execution && notice.execution.runId !== event.execution.runId) return false
  const id = turnId(notice)
  return id === turnId(event) && (id !== undefined || notice.execution?.runId === event.execution?.runId)
}
