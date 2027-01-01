// 续聊准入校验与接力后继复用（同步零 await）。
import { collabFollowUpError } from '../../team-collab/progress'
import { relayHold } from '../../relay-gate'
import { findHandoffSuccessor, prepareManualTaskStart } from '../../handoff'
import { MCP_HANDOFF_CUE, HANDOFF_CUE } from '../../prompts'
import { formatUserQuestionAnswer, type UserQuestionSubmitInput } from '../../../shared/user-question'
import type { Task } from '../../../shared/types'
import type { TaskStore } from '../../store'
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
  if (task.teamCollabRef) {
    const error = collabFollowUpError(ports.store, task)
    const parent = task.parentTaskId && ports.store.get(task.parentTaskId)
    if (error || !parent || parent.status !== 'running' || opts?.origin === 'user') {
      return { settled: { ok: false, error: error ?? '请由当前运行的直属队长追问联合攻坚子单' } }
    }
  }
  const held = relayHold(ports.store.list(), taskId)
  if (held) return { settled: { ok: false, error: held } }
  const message = content.trim()
  if (!message) return { settled: { ok: false, error: '追问不能为空' } }
  if (!ports.enforceMeetingGuard(task)) return { settled: { ok: false, error: '会议已停止或删除，会话不再恢复' } }
  if (task.status === 'running') return { settled: { ok: false, code: 'task_busy', error: '任务正在运行（长时间无输出时可先「停止」再「重新运行」）' } }
  if (ports.taskScopes.peek(taskId)?.compacting) return { settled: { ok: false, error: '当前会话正在压缩上下文，请稍候片刻再发送' } }
  // cancelled 也放行：目标模式停止/用户取消后的任务仍可追问续聊，别把 Issue 卡死在"任务尚未完成"
  if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled') return { settled: { ok: false, code: 'task_busy', error: '任务尚未完成' } }
  if (opts?.pendingAttempt && (opts.wait !== false || !opts.pendingAttempt.guard(task, ports.store.list()))) {
    return { settled: { ok: false, error: '待发送追问的目标或发送条件已变化' } }
  }
  if (task.pendingQuestion?.status === 'pending') {
    ports.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { pendingQuestion: { ...task.pendingQuestion, status: 'cancelled', answeredAt: Date.now() } })
    ports.pushTask(taskId)
  }
  // 显式接力入口（按钮）：把人工意图翻译成协议标记指令（recordUser 仍记原话）；
  // 追问正文里出现"下一阶段"等字样不会被再当成接力信号
  const wantsHandoff = !task.parentTaskId && opts?.relay === true
  if (wantsHandoff) {
    const existing = findHandoffSuccessor(ports.store.list(), task)
    if (existing && opts?.pendingAttempt) return { settled: { ok: false, error: '本阶段已有接力后继' } }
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
      ports.recordUser(taskId, message, {}, reuseStamp, opts?.origin ?? 'system')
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

export interface AnswerUserQuestionPorts {
  readonly shuttingDown: boolean
  readonly store: Pick<TaskStore, 'get' | 'updateIf' | 'transaction'>
  pushTask(taskId: string): void
  enqueue(task: Task): void
  note(taskId: string, text: string): void
  followUp(taskId: string, content: string, opts: { wait: false; skipTriage: true }): Promise<{ ok: boolean; error?: string }>
}

/** 处理 ask_user 选项栏提交，包括 transfer 后继排队写入或唤醒续聊 */
export async function answerUserQuestionFlow(
  ports: AnswerUserQuestionPorts,
  taskId: string,
  input: UserQuestionSubmitInput
): Promise<{ ok: boolean; error?: string }> {
  if (ports.shuttingDown) return { ok: false, error: '运行器正在关闭' }
  const task = ports.store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  if (task.status === 'running') return { ok: false, error: '任务正在执行中，暂不可提交选项' }
  const pq = task.pendingQuestion
  if (!pq || pq.status !== 'pending' || pq.questionId !== input.questionId) return { ok: false, error: '选项栏不存在或已失效' }
  const expected = { status: task.status, runId: task.runId, executionOwner: task.executionOwner }
  if (task.transfer && task.status === 'queued') {
    let answer: string
    try {
      answer = input.action === 'cancel' ? '用户跳过了待答问题，未授予额外权限。' : formatUserQuestionAnswer(pq, input.answers ?? [])
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
    const updated = ports.store.transaction(tx => {
      const current = tx.get(taskId)
      if (!current || current.pendingQuestion?.status !== 'pending' || current.pendingQuestion.questionId !== pq.questionId) return
      return tx.update(taskId, {
        prompt: current.prompt + '\n\n' + answer,
        pendingQuestion: { ...pq, status: input.action === 'cancel' ? 'cancelled' : 'answered', answeredAt: Date.now(), answers: input.answers }
      }, expected)
    })
    if (!updated) return { ok: false, error: '任务状态已变化' }
    ports.pushTask(taskId)
    if (!updated.parked) ports.enqueue(updated)
    return { ok: true }
  }
  if (input.action === 'cancel') {
    if (!ports.store.updateIf(taskId, expected, { pendingQuestion: { ...pq, status: 'cancelled', answeredAt: Date.now() } })) return { ok: false, error: '任务状态已变化' }
    ports.note(taskId, '已跳过选项栏')
    ports.pushTask(taskId)
    return { ok: true }
  }
  let formatted: string
  try { formatted = formatUserQuestionAnswer(pq, input.answers ?? []) } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
  if (!ports.store.updateIf(taskId, expected, { pendingQuestion: { ...pq, status: 'answered', answeredAt: Date.now(), answers: input.answers } })) return { ok: false, error: '任务状态已变化' }
  ports.pushTask(taskId)
  let result: { ok: boolean; error?: string }
  try { result = await ports.followUp(taskId, formatted, { wait: false, skipTriage: true }) } catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) } }
  if (!result.ok) {
    const current = ports.store.get(taskId)
    if (current?.pendingQuestion?.questionId === pq.questionId && current.pendingQuestion.status === 'answered') {
      ports.store.updateIf(taskId, { status: current.status, runId: current.runId, executionOwner: current.executionOwner }, { pendingQuestion: pq })
      ports.pushTask(taskId)
    }
  }
  return result
}
