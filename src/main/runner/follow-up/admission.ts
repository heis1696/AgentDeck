// 续聊准入校验与接力后继复用（同步零 await）。
import { findHandoffSuccessor, prepareManualTaskStart } from '../../handoff'
import { MCP_HANDOFF_CUE, HANDOFF_CUE } from '../../prompts'
import { requestSpanStamp } from '../request-span'
import type { AdmissionPorts } from './ports'
import type { AdmittedFollowUp, FollowUpOptions, FollowUpResult } from './state'

/** 返回 settled 表示本次追问到此为止；否则返回后续步骤用到的数据 */
export function admitFollowUp(
  ports: AdmissionPorts,
  taskId: string,
  content: string,
  opts?: FollowUpOptions
): { settled: FollowUpResult } | { settled?: undefined; admitted: AdmittedFollowUp } {
  if (ports.shuttingDown) return { settled: { ok: false, error: '运行器正在关闭' } }
  const task = ports.store.get(taskId)
  if (!task) return { settled: { ok: false, error: '任务不存在' } }
  const message = content.trim()
  if (!message) return { settled: { ok: false, error: '追问不能为空' } }
  if (!ports.enforceMeetingGuard(task)) return { settled: { ok: false, error: '会议已停止或删除，会话不再恢复' } }
  if (task.status === 'running') return { settled: { ok: false, code: 'task_busy', error: '任务正在运行（长时间无输出时可先「停止」再「重新运行」）' } }
  if (ports.taskScopes.peek(taskId)?.compacting) return { settled: { ok: false, error: '当前会话正在压缩上下文，请稍候片刻再发送' } }
  // cancelled 也放行：目标模式停止/用户取消后的任务仍可追问续聊，别把 Issue 卡死在"任务尚未完成"
  if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled') return { settled: { ok: false, code: 'task_busy', error: '任务尚未完成' } }
  if (task.pendingQuestion?.status === 'pending') {
    ports.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { pendingQuestion: { ...task.pendingQuestion, status: 'cancelled', answeredAt: Date.now() } })
    ports.pushTask(taskId)
  }
  // 显式接力入口（按钮）：把人工意图翻译成协议标记指令（recordUser 仍记原话）；
  // 追问正文里出现"下一阶段"等字样不会被再当成接力信号
  const wantsHandoff = !task.parentTaskId && opts?.relay === true
  if (wantsHandoff) {
    const existing = findHandoffSuccessor(ports.store.list(), task)
    if (existing) {
      try {
        if (ports.onContinue && !ports.onContinue({ sourceTaskId: taskId, issueId: task.issueId!, brief: existing.prompt, start: 'parked' })) {
          return { settled: { ok: false, error: '阶段接力后继无法复用' } }
        }
      } catch (error) {
        return { settled: { ok: false, error: error instanceof Error ? error.message : String(error) } }
      }
      const reuseSpanId = !ports.isDispatchIdentityExempt(task) ? (task.requestSpanId?.trim() || undefined) : undefined
      const reuseStamp = reuseSpanId
        ? requestSpanStamp(reuseSpanId, false, ports.isLeaderCapable(task, ports.backends.get(task.backend)))
        : undefined
      ports.recordUser(taskId, message, {}, reuseStamp)
      if (task.relayConclusion) {
        ports.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { relayConclusion: undefined })
        ports.pushTask(taskId)
      }
      ports.invalidateRecoveryTicket(taskId)
      const started = prepareManualTaskStart(ports.store, existing.id)
      if (started) ports.enqueue(started)
      return { settled: { ok: true, ...(opts?.collectFinal ? { finalText: '阶段接力后继已存在，未重复创建。' } : {}) } }
    }
  }
  const backend = ports.backends.get(task.backend)
  if (!backend) return { settled: { ok: false, error: '后端不可用' } }
  if (!ports.kernel.sessionOf(taskId) && !task.sessionId) return { settled: { ok: false, error: '无会话可恢复', sessionInvalid: true } }
  const hostCtx = ports.resolveHostContext(task, backend)
  const baseFollowUpContent = wantsHandoff ? `${hostCtx.transport === 'mcp' ? MCP_HANDOFF_CUE : HANDOFF_CUE}\n（用户原话：${message}）` : message
  // 领队续聊同样武装台账（Prompt 模式开正文嗅探，MCP 模式仅初始化台账）；办公室会话不武装
  if (hostCtx.isLeader) ports.armDelegateSniffer(taskId, { sniffText: hostCtx.transport !== 'mcp' })
  return { admitted: { taskId, task, message, opts, backend, hostCtx, wantsHandoff, baseFollowUpContent } }
}
