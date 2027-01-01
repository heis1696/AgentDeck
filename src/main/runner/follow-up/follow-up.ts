// 续聊串接：准入、认领、迟到回灌状态、回合执行与统一清账。
import { readTurnEndReason, type BackendTurnEndReason } from '../../backends/types'
import { admitFollowUp } from './admission'
import { acceptPendingRun, beginFollowUpRun } from './claim'
import { LateDelivery } from './late-delivery'
import type { FollowUpPorts } from './ports'
import type { ClaimedFollowUp, FollowUpInternalOptions, FollowUpOptions, FollowUpResult, FollowUpTurnResult } from './state'
import { runFollowUpTurn } from './turn'

export async function runFollowUp(
  ports: FollowUpPorts,
  taskId: string,
  content: string,
  opts?: FollowUpOptions,
  internalOpts?: FollowUpInternalOptions
): Promise<FollowUpResult> {
  const admission = admitFollowUp(ports.admission, taskId, content, opts)
  if (admission.settled) return admission.settled
  const { admitted } = admission
  const { task } = admitted

  const runId = ports.newRunId(taskId)
  // A dead live session may fall through to resume. Both paths belong to
  // this one follow-up Run, so initialize its identity exactly once.
  let opened: Awaited<ReturnType<typeof beginFollowUpRun>>
  const claimPorts = ports.claim.runtimeStatus ? ports.claim : { ...ports.claim, runtimeStatus: ports.runtimeStatus }
  try { opened = await beginFollowUpRun(claimPorts, admitted, runId, internalOpts) }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
  if (!opened) return { ok: false, error: '任务已开始新的执行，本次追问未生效' }
  const { claim } = opened
  const follow: ClaimedFollowUp = { ...admitted, ...opened }
  // 回合失败的统一收口；续聊不自动重试。返回是否保留了会话
  const failFollowUp = async (error: string, endReason: BackendTurnEndReason | undefined): Promise<boolean> => {
    const { sessionKept } = await ports.failTurn(claim, error, endReason)
    ports.pushTask(taskId)
    return sessionKept
  }
  if (opts?.onExecution) ports.kernel.registerTurnStartObserver(claim.runId, opts.onExecution)
  // B3 / B4 迟到调查监测凭据对账 + 统一无损落盘/预算附送：
  // 异步预落盘无损副本（纯幂等，不提前盖戳/不提前推进家族备注版本），
  // 延迟到真正调用后端 send / start 前零 await 同步复验、领证、导入本新 Run 的 FeedbackRegistry 并组装正文；
  // 发送失败在 live→resume 回落及 executeTurn.finally 统一释放凭据允许下次追问重试。
  const late = new LateDelivery(ports.lateDelivery, follow)

  // UI 追问传 wait:false：回合在后台跑、IPC 在 beginRun 后即返回——渲染层 busy 不
  // 锁整轮，否则「停止」会禁用到回合结束。默认（goal/meeting/sidecar 等自动化
  // 调用方）仍等整轮结束以拿 finalText。
  let accepted = !opts?.pendingAttempt
  const executeTurn = async (): Promise<FollowUpTurnResult> => {
    let releaseAgentSlot: (() => void) | undefined
    try {
      if (!accepted) throw new Error('待发送追问的宿主受理凭证未提交')
      if (task.agentId) {
        if (!ports.isCurrentRun(claim)) return { ok: false, error: '任务等待名额时已取消或执行归属已变更' }
        ports.runtimeStatus?.setPhase(taskId, 'preparing', {
          runId: claim.runId,
          detail: '等待同成员并发槽位'
        })
        releaseAgentSlot = await ports.acquireFollowUpAgentSlot(task, claim)
        if (!releaseAgentSlot) return { ok: false, error: '任务等待名额时已取消或执行归属已变更' }
      }
      // After admission and slot acquisition, before the first send (including live → resume fallback).
      // A failed compression is logged by the runner and must not consume the user's follow-up.
      const compact = ports.compactBeforeFollowUp?.(claim)
      if (compact) {
        await compact
        if (!ports.isCurrentRun(claim)) return { ok: false, error: '压缩期间续聊已取消' }
      }
      return await runFollowUpTurn(ports, follow, late, failFollowUp)
    } catch (error) {
      // 包住 wait:false 与 wait!==false 两条路：意外抛出（收尾/持久层异常）也要把本运行
      // 显式收口，不能只靠后台 .catch 或让调用方静默挂 running。
      const msg = error instanceof Error ? error.message : String(error)
      if (ports.isCurrentRun(claim)) await failFollowUp(msg, readTurnEndReason(error))
      return { ok: false, error: msg }
    } finally {
      releaseAgentSlot?.()
      late.release()
      ports.kernel.dropTurnStartObserver(claim.runId)
      ports.endRun(taskId, claim.runId)
      ports.dispatchRecovery.finishRun(taskId, claim.runId)
      // liveSession 续聊与全部早退分支的启动句柄统一在此清账（followUp 从不清账的泄漏根因）
      ports.kernel.dropLaunchHandleForClaim(taskId, claim)
    }
  }
  if (opts?.wait === false) {
    // 后台回合自身失败已走 failTask→pushTask 广播显错；这里只兜意外抛出，防静默挂 running
    // 先登记后台回合，再提交受理凭证。队列回合等到下一微任务才允许进入后端。
    const turn = opts?.pendingAttempt ? Promise.resolve().then(executeTurn) : executeTurn()
    void ports.trackTurn(taskId, turn).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e)
      ports.failTask(taskId, msg, claim)
      ports.pushTask(taskId)
    })
    if (opts?.pendingAttempt) {
      accepted = acceptPendingRun(claimPorts, follow)
      if (!accepted) return { ok: false, error: '待发送追问的执行归属或消息已变化' }
    }
    return { ok: true }
  }
  return ports.trackTurn(taskId, executeTurn())
}
