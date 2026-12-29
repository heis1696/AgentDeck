// 待发送队列（执行完成后自动发送）与立即发送（安全中断 + 保留会话续聊）。
// 阶段 3 安全性：停止并发送无条件守后继/转接/暂停/停止/未决外部动作/未送达更正（旧调用同守），
// expected 调用另核 runId/requestSpanId/需求版本；pendingQuestion 未处置阻止强发；中断等待必须
// 确认收尾（超时或 cancel warning 一律失败保留原位，绝不带未知继续投递），等待后复核问卷/后继/
// 归属防错投（owner 清空视为正常停止不误拒）；暂停/停止只认 relayControl，显式恢复不受链上旧
// 历史影响；「已发出」仅在发送受理成功后标记，失败保留原位。
import { randomBytes, randomUUID } from 'node:crypto'
import { createExecutionOwner, processOwnerState } from '../persistence'
import { followUpFingerprint, isUnclaimedPendingFollowUp } from '../pending-follow-up'
import { matchesAttempt } from './follow-up/claim'
import type { PendingAttempt } from './follow-up/state'
import { hasVerifiedFollowUpReceipt, withdrawPendingFollowUp } from './follow-up/withdrawal'
import { MAX_PENDING_FOLLOWUPS, MAX_PENDING_FOLLOWUP_CONTENT, type PendingFollowUp, type Task, type ThinkingLevel, type ThinkingSource } from '../../shared/types'
import { isOfficeTask } from '../agent-sessions'
import type { AgentBackend } from '../backends/types'
import type { WatchdogReleaseCause } from '../execution/execution-kernel'
import { awaitingVerification, pendingGuidance as hasUndeliveredGuidance } from '../relay-gate'
import { findHandoffSuccessor } from '../handoff'
import type { IssuePipeline } from '../pipeline/issue-pipeline'
import { sameExecutionOwner, type TaskExpectation, type TaskStore } from '../store'
import type { TaskScopes } from './scopes'

/** 兜底等待：立即发送中断后等旧回合收尾的 2s 上限（不无限等，防旧回合挂死拖住新追问） */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 当前生效需求版本：未建档的普通任务固定为 1（与接力档案初始版本一致） */
function currentRequirementVersion(task: Pick<Task, 'relayProgress'>): number {
  return task.relayProgress?.requirementVersion ?? 1
}

/** 用户暂停/停止只认 relayControl：cancel 等系统路径写出的 relayProgress.state=stopped 不是
 *  用户主动结束施工，不据此拦正常立即发送。自身有显式控制（含 resume/enable）即以其为准，
 *  显式恢复后不被链上旧历史暂停影响；自身无控制才沿 continuesFrom 上溯找最近的用户控制。 */
function relayPauseStopBlocked(list: readonly Task[], start: Task): boolean {
  if (start.relayGuard?.decision === 'pause') return true
  let current: Task | undefined = start
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.relayControl !== undefined) return current.relayControl === 'pause' || current.relayControl === 'stop'
    const prevId: string | undefined = current.continuesFrom
    current = prevId ? list.find((entry) => entry.id === prevId) : undefined
  }
  return false
}

interface FollowUpOptions {
  pendingAttempt?: PendingAttempt
  relay?: boolean
  origin?: 'user'
  wait?: boolean
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
}

export interface PendingFollowUpPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'transaction' | 'readEvents'>
  readonly taskScopes: Pick<TaskScopes, 'of' | 'peek'>
  readonly pipeline: Pick<IssuePipeline<Task>, 'begin' | 'end' | 'has'>
  isShuttingDown(): boolean
  pushTask(taskId: string): void
  note(taskId: string, text: string): void
  enforceMeetingGuard(task: Task): boolean
  backendOf(backendId: Task['backend']): AgentBackend | undefined
  /** 内存会话已建立的 sessionId */
  liveSessionId(taskId: string): string | undefined
  activeRunOf(taskId: string): Promise<unknown> | undefined
  activeTurnOf(taskId: string): Promise<unknown> | undefined
  followUp(taskId: string, content: string, opts: FollowUpOptions): Promise<{ ok: boolean; error?: string }>
  followUpInternal(taskId: string, content: string, opts: FollowUpOptions, internalOpts: { supersededPreviousRun?: boolean }): Promise<{ ok: boolean; error?: string }>
  cancel(
    taskId: string,
    note: { reason?: string; preserveProviderSession?: boolean; customNote?: string; releaseCause?: WatchdogReleaseCause; transferExpected?: TaskExpectation }
  ): Promise<{ ok: boolean; error?: string; warning?: string }>
}

function isQueued(item: PendingFollowUp): boolean {
  return item.state === undefined || item.state === 'queued'
}

function canSend(task: Task, list: Task[]): boolean {
  return !task.deliveryTransferToTaskId && task.pendingQuestion?.status !== 'pending' &&
    !findHandoffSuccessor(list, task) && !relayPauseStopBlocked(list, task) &&
    !awaitingVerification(list, task.id) && !hasUndeliveredGuidance(task)
}

function resetQueued(item: PendingFollowUp, lastError: string): PendingFollowUp {
  const { id, content, createdAt, updatedAt, relay } = item
  return {
    id, content, createdAt, state: 'queued', lastError: lastError.slice(0, 240),
    ...(updatedAt ? { updatedAt } : {}), ...(relay ? { relay } : {})
  }
}

export class PendingFollowUps {
  constructor(private readonly ports: PendingFollowUpPorts) {}

  /** 已受理条目 id（FIFO 有界），用于区分「已自动发出」与「不存在」。 */
  private readonly dispatchedPendingFollowUpIds = new Set<string>()
  private readonly dispatchedPendingFollowUpOrder: string[] = []

  /** 追问正文公共校验：trim 非空 + 长度上限。返回错误文案，null = 合法 */
  private validateFollowUpContent(content: string): string | null {
    const text = content.trim()
    if (!text) return '待发送内容不能为空'
    if (text.length > MAX_PENDING_FOLLOWUP_CONTENT) return `待发送内容过长（最多 ${MAX_PENDING_FOLLOWUP_CONTENT} 字）`
    return null
  }

  private claim(task: Task, snapshot: PendingFollowUp, automatic: boolean, relay = snapshot.relay): PendingAttempt | undefined {
    const item = {
      ...snapshot, relay, state: 'claimed' as const, lastError: undefined,
      attemptId: randomUUID(), owner: createExecutionOwner(), runId: undefined, receipt: undefined,
      retryUncertain: (snapshot.state === 'uncertain' || !isUnclaimedPendingFollowUp(snapshot)) || undefined,
      fingerprint: followUpFingerprint(task.id, { content: snapshot.content, relay })
    }
    const guard = (current: Task, list: Task[]) => current.runId === task.runId &&
      (sameExecutionOwner(current.executionOwner, task.executionOwner) || (!automatic && !current.executionOwner)) &&
      current.requestSpanId === task.requestSpanId && currentRequirementVersion(current) === currentRequirementVersion(task) &&
      (!automatic || (current.status === 'done' && current.pendingFollowUps?.[0]?.id === snapshot.id)) && canSend(current, list)
    const claimed = this.ports.store.transaction(tx => {
      const current = tx.get(task.id)
      if (!current || !guard(current, tx.list())) return false
      const queue = current.pendingFollowUps ?? []
      const entry = queue.find(value => value.id === snapshot.id)
      if (!entry || (automatic && (queue[0] !== entry || !isUnclaimedPendingFollowUp(entry))) ||
        (!automatic && !isUnclaimedPendingFollowUp(entry) && entry.state !== 'uncertain' && !isQueued(entry))) return false
      if (entry.createdAt !== snapshot.createdAt || entry.updatedAt !== snapshot.updatedAt ||
        entry.attemptId !== snapshot.attemptId || entry.state !== snapshot.state ||
        followUpFingerprint(task.id, entry) !== followUpFingerprint(task.id, snapshot)) return false
      if (queue.some(value => !isQueued(value) && value.state !== 'uncertain')) return false
      return !!tx.update(task.id, { pendingFollowUps: queue.map(value => value === entry ? item : value) })
    })
    if (!claimed) return
    return { taskId: task.id, item, guard }
  }

  private startSending(attempt: PendingAttempt): boolean {
    return this.ports.store.transaction(tx => {
      const task = tx.get(attempt.taskId)
      if (!task || task.status === 'running' || task.status === 'queued' || !attempt.guard(task, tx.list())) return false
      const queue = task.pendingFollowUps ?? []
      const item = queue.find(entry => entry.id === attempt.item.id)
      if (!item || item.state !== 'claimed' || item.runId || item.receipt || !matchesAttempt(task.id, item, attempt)) return false
      return !!tx.update(task.id, { pendingFollowUps: queue.map(entry => entry === item ? { ...item, state: 'sending' } : entry) })
    })
  }

  private hasReceipt(taskId: string, item: PendingFollowUp): boolean {
    return hasVerifiedFollowUpReceipt(this.ports.store, taskId, item)
  }

  private finish(attempt: PendingAttempt, error?: string, uncertain = false): boolean {
    const { taskId } = attempt
    const sent = this.ports.store.transaction(tx => {
      const task = tx.get(taskId)
      if (!task) return false
      const queue = task.pendingFollowUps ?? []
      const item = queue.find(entry => entry.id === attempt.item.id)
      if (!item || !matchesAttempt(taskId, item, attempt)) return false
      if (item.state === 'accepted') {
        if (task.runId !== item.runId || !sameExecutionOwner(task.executionOwner, item.owner) ||
          task.deliveryTransferToTaskId || !this.hasReceipt(taskId, item)) return false
        const next = queue.filter(entry => entry !== item)
        return !!tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
      }
      if (item.state !== 'claimed' && item.state !== 'sending') return false
      const reason = error || '发送结果未知，请核实状态后手动重试'
      const next: PendingFollowUp = item.runId || item.receipt || item.retryUncertain || uncertain || !error
        ? { ...item, state: 'uncertain', lastError: reason.slice(0, 240) }
        : resetQueued(item, reason)
      tx.update(taskId, { pendingFollowUps: queue.map(entry => entry === item ? next : entry) })
      return false
    })
    if (sent) this.markPendingFollowUpDispatched(attempt.item.id)
    this.ports.pushTask(taskId)
    return sent
  }

  /** 只处理已确认退出的进程。认领与绑定 Run 同事务，未绑定时可安全恢复。 */
  reconcileAfterRestart(): void {
    const dispatchedAfterRestart: string[] = []
    const recovered = this.ports.store.transaction(tx => {
      const tasks: string[] = []
      const list = tx.list()
      for (const task of list) {
        const queue = task.pendingFollowUps
        if (!queue?.length || (task.executionOwner && processOwnerState(task.executionOwner) !== 'dead')) continue
        const next: PendingFollowUp[] = []
        const taskDispatched: string[] = []
        let changed = false
        for (const item of queue) {
          if (isUnclaimedPendingFollowUp(item) || item.state === 'uncertain') {
            next.push(item)
            continue
          }
          const ownerState = item.owner === undefined && isQueued(item) ? 'dead' : processOwnerState(item.owner)
          if (ownerState !== 'dead') {
            next.push(item)
            continue
          }
          changed = true
          if (this.hasReceipt(task.id, item)) {
            taskDispatched.push(item.id)
            continue
          }
          if ((item.state === 'claimed' || item.state === 'sending') && !item.runId && !item.receipt &&
            !item.retryUncertain && item.attemptId && item.fingerprint === followUpFingerprint(task.id, item)) {
            next.push(resetQueued(item, '上次发送在认领运行前中断，已恢复排队'))
          } else {
            next.push({ ...item, state: 'uncertain', lastError: '上次发送结果未知，请核实状态后手动重试' })
          }
        }
        if (changed && !tx.update(task.id, { pendingFollowUps: next.length ? next : undefined })) continue
        dispatchedAfterRestart.push(...taskDispatched)
        const headAfter = changed ? next[0] : queue[0]
        if (changed || (task.status === 'done' && headAfter && isUnclaimedPendingFollowUp(headAfter) && canSend(task, list))) tasks.push(task.id)
      }
      return tasks
    })
    for (const id of dispatchedAfterRestart) this.markPendingFollowUpDispatched(id)
    // 构造期间宿主尚未挂接 GoalController 等回调依赖，落盘同步完成，通知延后。
    if (recovered.length) queueMicrotask(() => {
      if (this.ports.isShuttingDown()) return
      for (const taskId of recovered) {
        this.ports.pushTask(taskId)
        if (this.ports.store.get(taskId)?.status === 'done') this.maybeSchedulePendingFollowUpDrain(taskId)
      }
    })
  }

  private async dispatch(attempt: PendingAttempt, send: (opts: FollowUpOptions) => Promise<{ ok: boolean; error?: string }>) {
    if (!this.startSending(attempt)) {
      const error = '待发送消息或发送条件已变化，请刷新后重试'
      this.finish(attempt, error)
      return { ok: false, error }
    }
    let result: { ok: boolean; error?: string }
    let threw = false
    try {
      result = await send({ wait: false, origin: 'user', relay: attempt.item.relay, pendingAttempt: attempt })
    } catch (error) {
      threw = true
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (this.finish(attempt, result.ok ? undefined : result.error || '自动发送失败', threw)) return { ok: true }
    return { ok: false, error: result.error || '未能确认追问受理，已停止自动重发' }
  }

  private async sendQueued(task: Task, item: PendingFollowUp) {
    const attempt = this.claim(task, item, true)
    if (!attempt) return { ok: false, error: '待发送消息或发送条件已变化' }
    return this.dispatch(attempt, opts => this.ports.followUp(task.id, item.content, opts))
  }

  /** 将追问加入待发送队列。执行/排队中（或 failed/cancelled 等暂不自动发送的态）一律排队；
   *  提交瞬间任务恰好已完成且无待答选项栏、无接力后继时，直接发起追问（dispatched）。 */
  async enqueuePendingFollowUp(taskId: string, content: string, opts?: { relay?: boolean }): Promise<import('../../shared/contracts').PendingFollowUpAddResult> {
    const contentError = this.validateFollowUpContent(content)
    if (contentError) return { ok: false, error: contentError }
    const task = this.ports.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.parentTaskId) return { ok: false, error: '子任务不支持待发送追问，请在领队任务上操作' }
    if (isOfficeTask(task)) return { ok: false, error: '办公室会话不支持待发送追问' }
    if (task.council) return { ok: false, error: '脑内会议成员不支持待发送追问' }
    if (task.consult) return { ok: false, error: '专项咨询会话不支持待发送追问' }
    if (!this.ports.enforceMeetingGuard(task)) return { ok: false, error: '会议已停止或删除，会话不再恢复' }
    const text = content.trim()
    // done 快路径：点击瞬间任务恰好已完成（队列空、无待答选项栏、无接力后继）→ 先落盘，直接续聊；
    // 但同样尊重暂停/停止、未决外部动作与未送达指导——受阻时不直发，入队原样保留并留痕
    let directDispatch = false
    const held: { note?: string } = {}
    const queued = this.ports.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) return null
      const successorExists = findHandoffSuccessor(tx.list(), current) !== undefined
      if (current.status === 'done'
        && (current.pendingFollowUps?.length ?? 0) === 0
        && current.pendingQuestion?.status !== 'pending'
        && !successorExists) {
        if (relayPauseStopBlocked(tx.list(), current)) {
          held.note = '施工链已暂停或停止，消息已入待发送队列，恢复后可自动发送或手动处置'
        } else if (awaitingVerification(tx.list(), current.id)) {
          held.note = '存在未决外部动作（等待回执确认），消息已入待发送队列暂不自动发送'
        } else if (hasUndeliveredGuidance(current)) {
          held.note = '存在未送达的实时指导，消息已入待发送队列暂不自动发送'
        } else {
          directDispatch = !current.deliveryTransferToTaskId
        }
      }
      const list = current.pendingFollowUps ?? []
      if (list.length >= MAX_PENDING_FOLLOWUPS) return { full: true as const }
      const item: PendingFollowUp = {
        id: `pfu_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
        content: text,
        state: 'queued',
        createdAt: Date.now(),
        ...(opts?.relay === true ? { relay: true } : {})
      }
      if (!tx.update(taskId, { pendingFollowUps: [...list, item] })) return null
      return { full: false as const, item, target: current, blockedBySuccessor: successorExists }
    })
    if (!queued) return { ok: false, error: '任务不存在' }
    if (queued.full) return { ok: false, error: `待发送队列已满（最多 ${MAX_PENDING_FOLLOWUPS} 条）` }
    if (directDispatch) {
      const res = await this.sendQueued(queued.target, queued.item)
      if (res.ok) return { ok: true, dispatched: true }
      const current = this.ports.store.get(taskId)
      const item = current?.pendingFollowUps?.find(entry => entry.id === queued.item.id)
      if (!item) return { ok: false, error: res.error }
      if (current?.status !== 'running' && current?.status !== 'queued') {
        this.ports.note(taskId, isUnclaimedPendingFollowUp(item)
          ? `⚠ 追问自动发送失败：${res.error}（已保留在待发送队列，可手动立即发送/编辑/删除）`
          : `⚠ 追问发送结果未知：${item.lastError ?? res.error ?? '请核实状态'}（已保留在待发送队列，请核实状态后手动重试）`)
      }
      return { ok: true, item, queued: true }
    }
    // done 快路径被暂停/外部动作/未送达指导拦下时留痕：说明为何入队而不直发（后继拦截见下方 A4）
    if (held.note) this.ports.note(taskId, `⚠ ${held.note}`)
    // A4 反向顺序：有效后继已存在，新消息发到旧目标不会自动派发（drain 暂停）——
    // 明确留痕并保留手动处置（立即发送/编辑/删除），不静默滞留
    if (queued.blockedBySuccessor) {
      this.ports.note(taskId, '⚠ 本阶段已有接力后继，新入队的消息不会自动发送；可编辑/删除，或到后继任务继续')
    }
    this.ports.pushTask(taskId)
    return { ok: true, item: queued.item, queued: true }
  }

  /** 修改待发送队列中指定条目的正文（清除 lastError，保留队位；仅未认领干净排队条目可改） */
  updatePendingFollowUp(taskId: string, itemId: string, content: string): { ok: boolean; error?: string } {
    const contentError = this.validateFollowUpContent(content)
    if (contentError) return { ok: false, error: contentError }
    const text = content.trim()
    const outcome = this.ports.store.transaction<{ ok: boolean; error?: string }>((tx) => {
      const current = tx.get(taskId)
      if (!current) return { ok: false, error: '任务不存在' }
      const list = current.pendingFollowUps ?? []
      const index = list.findIndex((entry) => entry.id === itemId)
      if (index < 0) return { ok: false, error: '待发送消息不存在或已被发送' }
      if (!isUnclaimedPendingFollowUp(list[index])) {
        return {
          ok: false,
          error: list[index].state === 'accepted'
            ? '该消息已由宿主受理，不可编辑'
            : '该消息正在发送或结果不明，核实前不可编辑'
        }
      }
      const next = list.slice()
      next[index] = { ...next[index], content: text, updatedAt: Date.now(), lastError: undefined }
      if (!tx.update(taskId, { pendingFollowUps: next })) return { ok: false, error: '更新待发送消息失败' }
      return { ok: true }
    })
    if (!outcome.ok) return outcome
    this.ports.pushTask(taskId)
    return { ok: true }
  }

  /** 仅宿主受理且成功移出后记录已发出。 */
  private markPendingFollowUpDispatched(id: string) {
    if (this.dispatchedPendingFollowUpIds.has(id)) return
    this.dispatchedPendingFollowUpIds.add(id)
    this.dispatchedPendingFollowUpOrder.push(id)
    while (this.dispatchedPendingFollowUpOrder.length > 64) {
      const oldest = this.dispatchedPendingFollowUpOrder.shift()
      if (oldest !== undefined) this.dispatchedPendingFollowUpIds.delete(oldest)
    }
  }

  /** 追问队列三态撤回（单条或清空整队）：仅事务确认未认领已删除返回 ok:true/removed */
  removePendingFollowUp(taskId: string, itemId?: string): import('../../shared/contracts').WithdrawalResult {
    const { result, changed } = withdrawPendingFollowUp({
      store: this.ports.store,
      isDispatched: (id) => this.dispatchedPendingFollowUpIds.has(id)
    }, taskId, itemId)
    if (changed) this.ports.pushTask(taskId)
    return result
  }

  private abortSend(attempt: PendingAttempt | undefined, reason: string): import('../../shared/contracts').SendFollowUpNowResult {
    if (attempt) this.finish(attempt, reason)
    return { ok: false, error: reason }
  }

  /** 立即发送追问：任务执行中先安全中断当前回合（保留会话上下文）再立即续聊。
   *  支持正文直发（input.content）或从待发送队列挑指定条目（input.itemId），二选一。
   *  已知不可续聊（不支持 resume / 会话未建立 / 尚在排队）时绝不中断正在跑的任务。 */
  async sendFollowUpNow(taskId: string, input: import('../../shared/contracts').SendFollowUpNowInput): Promise<import('../../shared/contracts').SendFollowUpNowResult> {
    if (this.ports.isShuttingDown()) return { ok: false, error: '运行器正在关闭' }
    if (this.ports.taskScopes.peek(taskId)?.sendingNow) return { ok: false, error: '正在中断当前回合，请稍候' }
    const task = this.ports.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.parentTaskId) return { ok: false, error: '子任务不支持待发送追问，请在领队任务上操作' }
    if (isOfficeTask(task)) return { ok: false, error: '办公室会话不支持待发送追问' }
    if (task.council) return { ok: false, error: '脑内会议成员不支持待发送追问' }
    if (task.consult) return { ok: false, error: '专项咨询会话不支持待发送追问' }
    if (!this.ports.enforceMeetingGuard(task)) return { ok: false, error: '会议已停止或删除，会话不再恢复' }
    // pendingQuestion 未处置时阻止强发：不误杀运行中的回合，也绝不借 cancel 的默认分支清掉待答问卷
    if (task.pendingQuestion?.status === 'pending') {
      return { ok: false, error: '任务有待答问题未处置，请先回答或关闭选项栏再立即发送' }
    }
    // 阶段 3 停止并发送安全（无条件，expected 缺省的旧调用同守，不跳过任何一项）：
    // 后继、转接、暂停/停止、未决外部动作、未送达更正任一存在都不再向旧目标强发；
    // expected 调用另核观察目标（runId/requestSpanId/需求版本）。
    // 目标运行已自行结束不算失配（旧执行已安全停止，直接续聊即可）。
    const expected = input.expected
    if (expected && expected.taskId !== taskId) return { ok: false, error: '指令归属的任务与目标不一致，已拒绝执行' }
    const observedRunId = task.runId ?? null
    const observedOwner = task.executionOwner
    if (expected) {
      if ((expected.runId ?? null) !== observedRunId) return { ok: false, error: '目标运行已变化（指令针对的运行已结束或被取代），请刷新后重试' }
      if (currentRequirementVersion(task) !== expected.requirementVersion) {
        return { ok: false, error: `需求版本已变化（要求基于 v${expected.requirementVersion}，当前 v${currentRequirementVersion(task)}），请刷新后重试` }
      }
      if (expected.requestSpanId !== (task.requestSpanId ?? null)) {
        return { ok: false, error: '目标观察跨度已失效（该 span 绑定的运行已变化），请刷新后重试' }
      }
    }
    if (findHandoffSuccessor(this.ports.store.list(), task)) return { ok: false, error: '本阶段已有接力后继，停止并发送应面向后继任务，已拒绝发送到旧目标' }
    if (task.deliveryTransferToTaskId) return { ok: false, error: '该任务的处置权已转接，不能继续向旧目标停止并发送' }
    if (relayPauseStopBlocked(this.ports.store.list(), task)) return { ok: false, error: '施工链已暂停或停止，请先恢复后再停止并发送' }
    if (awaitingVerification(this.ports.store.list(), task.id)) return { ok: false, error: '存在未决外部动作（等待回执确认），确认结果前暂不能停止并发送' }
    if (hasUndeliveredGuidance(task)) return { ok: false, error: '存在未送达的更正指导，送达前不能停止并发送（避免依赖旧约束）' }
    /** 认领/发送前再核：runId 与执行归属绑定本次观察，归属已换手绝不投递；expected 调用另核需求版本。
     *  归属清空视为旧执行已正常停止（重跑/恢复路径会连 runId 一起换新，由 runId 核验拦新执行），不误拒绝。 */
    const targetMismatch = (current: Task): string | null => {
      if ((current.runId ?? null) !== observedRunId) return '目标运行已变化，为避免误投已取消本次发送（请刷新后重试）'
      if (current.executionOwner !== undefined && observedOwner !== undefined && !sameExecutionOwner(current.executionOwner, observedOwner)) {
        return '执行归属已变化，为避免误投已取消本次发送（请刷新后重试）'
      }
      if (current.requestSpanId !== task.requestSpanId || currentRequirementVersion(current) !== currentRequirementVersion(task)) return '需求或追问跨度已变化，请刷新后重试'
      if (expected && currentRequirementVersion(current) !== expected.requirementVersion) {
        return `需求版本已变化（要求基于 v${expected.requirementVersion}，当前 v${currentRequirementVersion(current)}），请刷新后重试`
      }
      return null
    }
    // 解析待发正文与 relay：itemId 从队列取，content 直接取输入。
    // itemId 同步记录条目快照，在认领事务中复核正文、接力模式和版本。
    let targetContent = ''
    let targetRelay = input.relay === true
    let itemSnapshot: PendingFollowUp | undefined
    if (input.itemId !== undefined) {
      const item = (task.pendingFollowUps ?? []).find((entry) => entry.id === input.itemId)
      if (!item) return { ok: false, error: '待发送消息不存在或已被发送' }
      targetContent = item.content
      if (input.relay === undefined) targetRelay = item.relay === true
      itemSnapshot = item
    } else {
      const contentError = this.validateFollowUpContent(input.content ?? '')
      if (contentError) return { ok: false, error: contentError }
      targetContent = (input.content ?? '').trim()
    }
    const backend = this.ports.backendOf(task.backend)
    if (!backend) return { ok: false, error: '后端不可用' }
    const wasRunning = task.status === 'running'
    if (task.status === 'queued') return { ok: false, error: '任务尚未开始执行，请先加入待发送队列' }
    if (wasRunning) {
      // 中断前严格前置校验：已知不可续聊（后端不支持 resume / 会话还没建立）时绝不误杀
      if (!backend.supportsResume) return { ok: false, error: `${backend.label} 不支持打断后立即续聊，请加入待发送等待本轮完成` }
      if (!(this.ports.liveSessionId(taskId) || task.sessionId)) return { ok: false, error: '当前会话尚未建立完成，请稍候再立即发送，或先加入待发送队列' }
    }
    const scope = this.ports.taskScopes.of(taskId)
    scope.sendingNow = true
    const pipelineKey = `${taskId}:immediate-followup`
    this.ports.pipeline.begin(pipelineKey)
    let attempt: PendingAttempt | undefined
    try {
      attempt = itemSnapshot && this.claim(task, itemSnapshot, false, targetRelay)
      if (itemSnapshot && !attempt) return { ok: false, error: '待发送消息或发送条件已变化，请刷新后重试' }
      let interrupted = false
      if (this.ports.store.get(taskId)?.status === 'running') {
        // 捕获旧在途执行，等 cancel 与旧回合 finally 收尾完毕再开新回合，
        // 防旧回合的清理逻辑反手误清即将启动的新追问状态
        const activeWork = [this.ports.activeRunOf(taskId), this.ports.activeTurnOf(taskId)].filter(Boolean)
        // 传已有 transferExpected 保护：cancel 在停止前按观察到的运行/归属再核一次，归属变化拒停新运行；
        // 该标记同时跳过 cancel 内部对待答问卷的自动作废分支（问卷保护已由前置守卫完成）
        const transferExpected: TaskExpectation = { status: 'running', runId: task.runId, executionOwner: observedOwner }
        const cancelled = await this.ports.cancel(taskId, { reason: '立即发送新追问', preserveProviderSession: true, customNote: '⚡ 已中断当前回合，立即发送新追问', releaseCause: 'superseded', transferExpected })
        // cancel 的 settle 收尾会 endScope 清掉本方法的在途账；立刻补回（在等旧回合收尾之前），
        // 保证中断→等旧回合→续聊全程 isIdle 绝不闪烁为 true
        if (!this.ports.pipeline.has(pipelineKey)) this.ports.pipeline.begin(pipelineKey)
        if (cancelled.ok) {
          interrupted = true
          if (cancelled.warning) {
            // cancel 带收尾警告（如事件落盘失败）：中断结果未知，绝不带着未知继续投递
            return this.abortSend(attempt, `中断未完全确认，已取消本次发送：${cancelled.warning}`)
          }
        } else {
          // TOCTOU 竞态兜底：前置检查到 cancel 之间原回合恰好自然结束（done/failed/cancelled）时
          // 无需报错，直接落入下方等待+复核；仍处于不可续聊态才回滚条目并报错
          const afterStatus = this.ports.store.get(taskId)?.status
          if (afterStatus !== 'done' && afterStatus !== 'failed' && afterStatus !== 'cancelled') {
            return this.abortSend(attempt, cancelled.error || '中断失败')
          }
        }
        // 旧执行结束等待必须确认：2s 上限内未确认收尾则结果未知——绝不继续投递（防新旧回合交错）
        const oldWorkSettled = await Promise.race([Promise.allSettled(activeWork).then(() => true), sleep(2_000).then(() => false)])
        if (!oldWorkSettled) {
          return this.abortSend(attempt, '旧回合收尾等待超时（2s 上限），收尾结果未知，为避免交错已取消本次发送')
        }
        // 等待后再次复核最新现场：运行/归属/需求换手、问卷、后继、暂停/停止、未决外部动作、
        // 未送达更正任一出现都不投递（防错投/防依赖旧约束）；归属清空视为旧执行已正常停止不误拒绝
        const afterWait = this.ports.store.get(taskId)
        if (!afterWait || afterWait.status === 'running' || afterWait.status === 'queued' || afterWait.deliveryTransferToTaskId) return this.abortSend(attempt, '旧运行未停止或执行权已转移')
        if (afterWait) {
          const blocked = targetMismatch(afterWait)
            ?? (afterWait.pendingQuestion?.status === 'pending' ? '等待期间出现待答问卷，已取消本次发送，请先处置问卷' : null)
            ?? (findHandoffSuccessor(this.ports.store.list(), afterWait) ? '等待期间出现接力后继，已取消本次发送，请面向后继任务' : null)
            ?? (relayPauseStopBlocked(this.ports.store.list(), afterWait) ? '等待期间施工链被暂停或停止，已取消本次发送' : null)
            ?? (awaitingVerification(this.ports.store.list(), afterWait.id) ? '等待期间出现未决外部动作，已取消本次发送' : null)
            ?? (hasUndeliveredGuidance(afterWait) ? '等待期间出现未送达的更正指导，已取消本次发送' : null)
          if (blocked) return this.abortSend(attempt, blocked)
        }
      }
      const send = (opts: FollowUpOptions) => this.ports.followUpInternal(taskId, targetContent, {
        ...opts,
        ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource !== undefined ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason !== undefined ? { thinkingReason: input.thinkingReason } : {}),
        ...(input.skipTriage !== undefined ? { skipTriage: input.skipTriage } : {})
      }, { supersededPreviousRun: interrupted })
      const res = attempt ? await this.dispatch(attempt, send) : await send({ wait: false, origin: 'user', relay: targetRelay })
      return {
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
        ...(interrupted ? { interrupted: true } : {})
      }
    } catch (error) {
      return this.abortSend(attempt, error instanceof Error ? error.message : String(error))
    } finally {
      this.ports.pipeline.end(pipelineKey)
      scope.sendingNow = false
    }
  }

  /** done 收尾钩子：待发送队列非空时按 FIFO 逐条自动派发。严格暂停守卫——任何一条不满足
   *  即不自动发送，队列原样保留供用户手动处置（立即发送 / 编辑 / 删除），并留痕说明未决项：
   *  待答选项栏、接力后继、暂停/停止、未决外部动作与未送达指导均拦自动派发。 */
  maybeSchedulePendingFollowUpDrain(taskId: string) {
    const scope = this.ports.taskScopes.of(taskId)
    if (this.ports.isShuttingDown() || scope.drainingFollowUps || scope.sendingNow) return
    const latest = this.ports.store.get(taskId)
    const head = latest?.pendingFollowUps?.[0]
    if (!latest || !head || !isUnclaimedPendingFollowUp(head)) return
    if (latest.pendingQuestion?.status === 'pending') return
    if (findHandoffSuccessor(this.ports.store.list(), latest)) return
    if (latest.parentTaskId || isOfficeTask(latest) || latest.council || latest.consult) return
    if (!this.ports.enforceMeetingGuard(latest)) return
    // 暂停/停止、未决外部动作、未送达指导：不自动派发，展示未决项后原样保留（手动处置入口不收走）
    if (relayPauseStopBlocked(this.ports.store.list(), latest)) {
      this.ports.note(taskId, '⏸ 施工链已暂停或停止，待发送消息暂不自动派发（可编辑/删除）')
      return
    }
    if (awaitingVerification(this.ports.store.list(), latest.id)) {
      this.ports.note(taskId, '⏸ 存在未决外部动作（等待回执确认），待发送消息暂不自动派发（可编辑/删除）')
      return
    }
    if (hasUndeliveredGuidance(latest)) {
      this.ports.note(taskId, '⏸ 存在未送达的实时指导，待发送消息暂不自动派发（可编辑/删除）')
      return
    }
    // finalizeDone 落库后到下一回合 claim 之间无缝保活 isIdle() === false
    scope.drainingFollowUps = true
    const pipelineKey = `${taskId}:pending-followup`
    this.ports.pipeline.begin(pipelineKey)
    const activeWork = [this.ports.activeRunOf(taskId), this.ports.activeTurnOf(taskId)].filter(Boolean)
    void (async () => {
      try {
        // 等旧 run()/executeTurn() 的 onFlowEnd 与 .finally() 全部收尾，再认领队头派发
        await Promise.allSettled(activeWork)
        await new Promise<void>((resolve) => queueMicrotask(resolve))
        if (this.ports.isShuttingDown()) return
        const result = await this.sendQueued(latest, head)
        if (!result.ok) this.ports.note(taskId, `⚠ 待发送追问未能自动发出：${result.error}（已暂停保留在待发送队列）`)
      } catch (error) {
        this.ports.note(taskId, `⚠ 待发送追问处理失败：${String(error)}`)
      } finally {
        scope.drainingFollowUps = false
        this.ports.pipeline.end(pipelineKey)
      }
    })()
  }
}
