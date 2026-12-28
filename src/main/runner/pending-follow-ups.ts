// 待发送队列（执行完成后自动发送）与立即发送（安全中断 + 保留会话续聊）。
import { randomBytes } from 'node:crypto'
import { MAX_PENDING_FOLLOWUPS, MAX_PENDING_FOLLOWUP_CONTENT, type PendingFollowUp, type Task, type ThinkingLevel, type ThinkingSource } from '../../shared/types'
import { isOfficeTask } from '../agent-sessions'
import type { AgentBackend } from '../backends/types'
import type { WatchdogReleaseCause } from '../execution/execution-kernel'
import { findHandoffSuccessor } from '../handoff'
import type { IssuePipeline } from '../pipeline/issue-pipeline'
import { sameExecutionOwner, type TaskStore } from '../store'
import type { TaskScopes } from './scopes'

/** 兜底等待：立即发送中断后等旧回合收尾的 2s 上限（不无限等，防旧回合挂死拖住新追问） */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface FollowUpOptions {
  relay?: boolean
  origin?: 'user'
  wait?: boolean
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
}

export interface PendingFollowUpPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'transaction'>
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
    note: { reason?: string; preserveProviderSession?: boolean; customNote?: string; releaseCause?: WatchdogReleaseCause }
  ): Promise<{ ok: boolean; error?: string }>
}

export class PendingFollowUps {
  constructor(private readonly ports: PendingFollowUpPorts) {}

  /** 已被取走派发的待发送条目 id（FIFO 有界）：移除时据此区分「已自动发出」与「不存在」 */
  private readonly dispatchedPendingFollowUpIds = new Set<string>()
  private readonly dispatchedPendingFollowUpOrder: string[] = []

  /** 追问正文公共校验：trim 非空 + 长度上限。返回错误文案，null = 合法 */
  private validateFollowUpContent(content: string): string | null {
    const text = content.trim()
    if (!text) return '待发送内容不能为空'
    if (text.length > MAX_PENDING_FOLLOWUP_CONTENT) return `待发送内容过长（最多 ${MAX_PENDING_FOLLOWUP_CONTENT} 字）`
    return null
  }

  /** 待发送条目恢复（发送失败/中断失败时回插队头原位，绝不丢用户消息）。幂等：条目已被
   *  用户并发改动（含重新入队同 id）时不覆盖。 */
  private restorePendingFollowUp(taskId: string, item: PendingFollowUp, index: number, lastError: string) {
    this.ports.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) return
      const list = current.pendingFollowUps ?? []
      if (list.some((entry) => entry.id === item.id)) return
      const next = list.slice()
      next.splice(Math.min(Math.max(index, 0), next.length), 0, { ...item, lastError: lastError.slice(0, 240) })
      tx.update(taskId, { pendingFollowUps: next })
    })
    this.ports.pushTask(taskId)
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
    // done 快路径：点击瞬间任务恰好已完成（队列空、无待答选项栏、无接力后继）→ 不排队，直接续聊
    let directDispatch = false
    const queued = this.ports.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) return null
      if (current.status === 'done'
        && (current.pendingFollowUps?.length ?? 0) === 0
        && current.pendingQuestion?.status !== 'pending'
        && !findHandoffSuccessor(tx.list(), current)) {
        directDispatch = true
        return null
      }
      const list = current.pendingFollowUps ?? []
      if (list.length >= MAX_PENDING_FOLLOWUPS) return { full: true as const }
      const item: PendingFollowUp = {
        id: `pfu_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
        content: text,
        createdAt: Date.now(),
        ...(opts?.relay === true ? { relay: true } : {})
      }
      tx.update(taskId, { pendingFollowUps: [...list, item] })
      return { full: false as const, item }
    })
    if (directDispatch) {
      let res: { ok: boolean; error?: string }
      try { res = await this.ports.followUp(taskId, text, { wait: false, relay: opts?.relay, origin: 'user' }) }
      catch (error) { res = { ok: false, error: error instanceof Error ? error.message : String(error) } }
      if (!res.ok) {
        // TOCTOU 兜底：事务判定 done 到 followUp 认领之间，若任务恰好已被其他通道拉起为 running/queued，
        // 顺势改入待发送队列而不把用户刚提交的消息打回报错
        const fallback = this.ports.store.transaction((tx) => {
          const current = tx.get(taskId)
          if (!current || (current.status !== 'running' && current.status !== 'queued')) return null
          const list = current.pendingFollowUps ?? []
          if (list.length >= MAX_PENDING_FOLLOWUPS) return { full: true as const }
          const item: PendingFollowUp = {
            id: `pfu_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
            content: text,
            createdAt: Date.now(),
            ...(opts?.relay === true ? { relay: true } : {})
          }
          tx.update(taskId, { pendingFollowUps: [...list, item] })
          return { full: false as const, item }
        })
        if (fallback && !fallback.full) {
          this.ports.pushTask(taskId)
          return { ok: true, item: fallback.item, queued: true }
        }
        if (fallback?.full) return { ok: false, error: `待发送队列已满（最多 ${MAX_PENDING_FOLLOWUPS} 条）` }
      }
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}), dispatched: res.ok }
    }
    if (!queued) return { ok: false, error: '任务不存在' }
    if (queued.full) return { ok: false, error: `待发送队列已满（最多 ${MAX_PENDING_FOLLOWUPS} 条）` }
    this.ports.pushTask(taskId)
    return { ok: true, item: queued.item, queued: true }
  }

  /** 修改待发送队列中指定条目的正文（清除 lastError，保留队位） */
  updatePendingFollowUp(taskId: string, itemId: string, content: string): { ok: boolean; error?: string } {
    const contentError = this.validateFollowUpContent(content)
    if (contentError) return { ok: false, error: contentError }
    if (!this.ports.store.get(taskId)) return { ok: false, error: '任务不存在' }
    const text = content.trim()
    let found = false
    this.ports.store.transaction((tx) => {
      const current = tx.get(taskId)
      const list = current?.pendingFollowUps ?? []
      const index = list.findIndex((entry) => entry.id === itemId)
      if (index < 0) return
      const next = list.slice()
      next[index] = { ...next[index], content: text, updatedAt: Date.now(), lastError: undefined }
      tx.update(taskId, { pendingFollowUps: next })
      found = true
    })
    if (!found) return { ok: false, error: '待发送消息不存在或已被发送' }
    this.ports.pushTask(taskId)
    return { ok: true }
  }

  /** 标记一条待发送已被取走派发（自动 drain 或立即发送） */
  private markPendingFollowUpDispatched(id: string) {
    if (this.dispatchedPendingFollowUpIds.has(id)) return
    this.dispatchedPendingFollowUpIds.add(id)
    this.dispatchedPendingFollowUpOrder.push(id)
    while (this.dispatchedPendingFollowUpOrder.length > 64) {
      const oldest = this.dispatchedPendingFollowUpOrder.shift()
      if (oldest !== undefined) this.dispatchedPendingFollowUpIds.delete(oldest)
    }
  }

  /** 移除待发送条目；省略 itemId = 清空该任务全部待发送 */
  removePendingFollowUp(taskId: string, itemId?: string): { ok: boolean; error?: string; code?: import('../../shared/contracts').IpcResultCode } {
    if (!this.ports.store.get(taskId)) return { ok: false, error: '任务不存在' }
    let ok = true
    this.ports.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) { ok = false; return }
      if (itemId === undefined) {
        // 清空整条队列：幂等成功（本就为空时无需写盘）
        if (!current.pendingFollowUps?.length) return
        tx.update(taskId, { pendingFollowUps: undefined })
        return
      }
      const list = current.pendingFollowUps ?? []
      const index = list.findIndex((entry) => entry.id === itemId)
      if (index < 0) { ok = false; return }
      const next = list.slice()
      next.splice(index, 1)
      tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
    })
    if (!ok) {
      const alreadySent = itemId !== undefined && this.dispatchedPendingFollowUpIds.has(itemId)
      return {
        ok: false,
        code: alreadySent ? 'pending_followup_already_sent' : 'pending_followup_not_found',
        error: alreadySent ? '该消息已自动发出' : '待发送消息不存在或已被发送'
      }
    }
    this.ports.pushTask(taskId)
    return { ok: true }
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
    // 解析待发正文与 relay：itemId 从队列取，content 直接取输入
    let targetContent = ''
    let targetRelay = input.relay === true
    if (input.itemId !== undefined) {
      const item = (task.pendingFollowUps ?? []).find((entry) => entry.id === input.itemId)
      if (!item) return { ok: false, error: '待发送消息不存在或已被发送' }
      targetContent = item.content
      if (input.relay === undefined) targetRelay = item.relay === true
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
    try {
      let removedItem: PendingFollowUp | undefined
      let removedIndex = -1
      if (input.itemId !== undefined) {
        this.ports.store.transaction((tx) => {
          const current = tx.get(taskId)
          const list = current?.pendingFollowUps ?? []
          const index = list.findIndex((entry) => entry.id === input.itemId)
          if (index < 0) return
          removedItem = list[index]
          removedIndex = index
          const next = list.slice()
          next.splice(index, 1)
          tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
        })
        if (!removedItem) return { ok: false, error: '待发送消息不存在或已被发送' }
        this.markPendingFollowUpDispatched(removedItem.id)
        this.ports.pushTask(taskId)
      }
      let interrupted = false
      if (this.ports.store.get(taskId)?.status === 'running') {
        // 捕获旧在途执行，等 cancel 与旧回合 finally 收尾完毕再开新回合，
        // 防旧回合的清理逻辑反手误清即将启动的新追问状态
        const activeWork = [this.ports.activeRunOf(taskId), this.ports.activeTurnOf(taskId)].filter(Boolean)
        const cancelled = await this.ports.cancel(taskId, { reason: '立即发送新追问', preserveProviderSession: true, customNote: '⚡ 已中断当前回合，立即发送新追问', releaseCause: 'superseded' })
        // cancel 的 settle 收尾会 endScope 清掉本方法的在途账；立刻补回（在等旧回合收尾之前），
        // 保证中断→等旧回合→续聊全程 isIdle 绝不闪烁为 true
        if (!this.ports.pipeline.has(pipelineKey)) this.ports.pipeline.begin(pipelineKey)
        if (cancelled.ok) {
          interrupted = true
          await Promise.race([Promise.allSettled(activeWork), sleep(2_000)])
        } else {
          // TOCTOU 竞态兜底：前置检查到 cancel 之间原回合恰好自然结束（done/failed/cancelled）时
          // 无需报错，直接落入下方 followUp 续聊即可；仍处于不可续聊态才回滚条目并报错
          const afterStatus = this.ports.store.get(taskId)?.status
          if (afterStatus !== 'done' && afterStatus !== 'failed' && afterStatus !== 'cancelled') {
            if (removedItem) this.restorePendingFollowUp(taskId, removedItem, removedIndex, cancelled.error || '中断失败')
            return { ok: false, error: cancelled.error }
          }
          await Promise.race([Promise.allSettled(activeWork), sleep(2_000)])
        }
      }
      let res: { ok: boolean; error?: string }
      try {
        res = await this.ports.followUpInternal(taskId, targetContent, {
          wait: false,
          relay: targetRelay,
          origin: 'user',
          ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
          ...(input.thinkingSource !== undefined ? { thinkingSource: input.thinkingSource } : {}),
          ...(input.thinkingReason !== undefined ? { thinkingReason: input.thinkingReason } : {}),
          ...(input.skipTriage !== undefined ? { skipTriage: input.skipTriage } : {})
        }, { supersededPreviousRun: interrupted })
      } catch (error) {
        res = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (!res.ok && removedItem) this.restorePendingFollowUp(taskId, removedItem, removedIndex, res.error || '立即发送失败')
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}), ...(interrupted ? { interrupted: true } : {}) }
    } finally {
      this.ports.pipeline.end(pipelineKey)
      scope.sendingNow = false
    }
  }

  /** done 收尾钩子：待发送队列非空时按 FIFO 逐条自动派发。严格暂停守卫——任何一条不满足
   *  即不自动发送，队列原样保留供用户手动处置（立即发送 / 编辑 / 删除）。 */
  maybeSchedulePendingFollowUpDrain(taskId: string) {
    const scope = this.ports.taskScopes.of(taskId)
    if (this.ports.isShuttingDown() || scope.drainingFollowUps || scope.sendingNow) return
    const latest = this.ports.store.get(taskId)
    if (!latest?.pendingFollowUps?.length) return
    if (latest.pendingQuestion?.status === 'pending') return
    if (findHandoffSuccessor(this.ports.store.list(), latest)) return
    if (latest.parentTaskId || isOfficeTask(latest) || latest.council || latest.consult) return
    if (!this.ports.enforceMeetingGuard(latest)) return
    // finalizeDone 落库后到下一回合 claim 之间无缝保活 isIdle() === false
    scope.drainingFollowUps = true
    const pipelineKey = `${taskId}:pending-followup`
    this.ports.pipeline.begin(pipelineKey)
    const expected = { status: 'done' as const, runId: latest.runId, executionOwner: latest.executionOwner }
    const activeWork = [this.ports.activeRunOf(taskId), this.ports.activeTurnOf(taskId)].filter(Boolean)
    void (async () => {
      try {
        // 等旧 run()/executeTurn() 的 onFlowEnd 与 .finally() 全部收尾，再原子摘队头派发
        await Promise.allSettled(activeWork)
        await new Promise<void>((resolve) => queueMicrotask(resolve))
        if (this.ports.isShuttingDown()) return
        let head: PendingFollowUp
        const popped = this.ports.store.transaction((tx) => {
          const current = tx.get(taskId)
          if (!current) return null
          if (current.status !== expected.status || current.runId !== expected.runId || !sameExecutionOwner(current.executionOwner, expected.executionOwner)) return null
          if (current.pendingQuestion?.status === 'pending') return null
          if (findHandoffSuccessor(tx.list(), current)) return null
          const list = current.pendingFollowUps ?? []
          if (!list.length) return null
          const [first, ...rest] = list
          tx.update(taskId, { pendingFollowUps: rest.length ? rest : undefined })
          return first
        })
        if (!popped) return
        head = popped
        this.markPendingFollowUpDispatched(head.id)
        this.ports.pushTask(taskId)
        let res: { ok: boolean; error?: string }
        try { res = await this.ports.followUp(taskId, head.content, { wait: false, relay: head.relay, origin: 'user' }) }
        catch (error) { res = { ok: false, error: error instanceof Error ? error.message : String(error) } }
        if (!res.ok) {
          // 放回队头并留时间线提示：自动发送失败 ≠ 丢弃，用户可立即发送/编辑/删除
          this.ports.store.transaction((tx) => {
            const current = tx.get(taskId)
            if (!current) return
            const list = current.pendingFollowUps ?? []
            if (list.some((entry) => entry.id === head.id)) return
            tx.update(taskId, { pendingFollowUps: [{ ...head, lastError: (res.error || '自动发送失败').slice(0, 240) }, ...list] })
          })
          this.ports.note(taskId, `⚠ 待发送追问未能自动发出：${res.error || '未知错误'}（已暂停保留在待发送队列）`)
          this.ports.pushTask(taskId)
        }
      } finally {
        scope.drainingFollowUps = false
        this.ports.pipeline.end(pipelineKey)
      }
    })()
  }
}
