/**
 * 新版专项咨询（Consult 2.0）发起前倒计时确认条状态机（纯 TS，无 React / DOM 依赖，可直接在 Node 跑冒烟）。
 *
 * 交互契约（对标 triage-flow.ts + 视觉基准原型场景 3）：
 * - 零偷跑：主进程推来 PendingConsultBatch 后先在本机倒计时（默认 5s），期间不启动目标专员；
 * - 多批排队：同时间若收到多个任务的咨询确认请求，FIFO 排队，一次只展示队首，结算后自动接棒下一批；
 * - 原位更新：主进程在多项批次内取消单项时，会以同 batchId 推送缩减后的批次——原地更新并保持剩余计时；
 * - 悬停暂停：鼠标移入立即冻结本地倒计时并通知主进程 pauseConfirm(batchId, true) 续期保底超时；
 *   移出后按剩余时间恢复计时并通知 pauseConfirm(batchId, false)；
 * - 批量单选：同回合多专员默认全选，用户可单独勾选/取消某一位后点「立即允许」或等超时按当前勾选放行；
 * - 外部关闭：收到主进程 onConfirmClosed(batchId)（如主任务被停止或保底超时）时立即清理本地条目与计时器。
 */
import type { ConsultConfirmResolution, PendingConsultBatch } from '../../../shared/consult'

export const DEFAULT_CONSULT_CONFIRM_MS = 5000
const MIN_COUNTDOWN_MS = 500
const MIN_SYNC_REMAINING_MS = 1500

export interface ConsultConfirmTimers {
  set: (fn: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}

export interface ConsultConfirmPorts {
  resolveConfirm: (resolution: ConsultConfirmResolution) => Promise<{ ok: boolean; error?: string }> | void
  pauseConfirm?: (batchId: string, paused: boolean) => Promise<{ ok: boolean }> | void
}

export interface ActiveConsultConfirmBatch {
  batch: PendingConsultBatch
  /** 当前勾选允许放行的 itemId 列表 */
  checkedIds: readonly string[]
  /** 展开完整提问正文的 itemId 列表 */
  expandedIds: readonly string[]
  /** 本批次倒计时总时长（ms） */
  durationMs: number
  /** 当前剩余毫秒（hover 暂停时冻结，未暂停时配对 deadlineAt 供 UI 平滑绘制进度条） */
  remainingMs: number
  /** 未暂停时的到期时间戳（ms）；暂停时为 null */
  deadlineAt: number | null
  hovered: boolean
}

export interface ConsultConfirmFlowState {
  active: ActiveConsultConfirmBatch | null
  /** 后续排队等待确认的批次数（不含当前 active） */
  queuedCount: number
}

export const IDLE_CONSULT_CONFIRM_STATE: ConsultConfirmFlowState = Object.freeze({
  active: null,
  queuedCount: 0
})

export interface ConsultConfirmFlowOptions {
  ports: ConsultConfirmPorts
  timers?: ConsultConfirmTimers
  now?: () => number
  onChange?: (state: ConsultConfirmFlowState) => void
}

export interface ConsultConfirmFlowController {
  getState(): ConsultConfirmFlowState
  subscribe(listener: () => void): () => void
  enqueueBatch(batch: PendingConsultBatch, opts?: { fromSync?: boolean }): void
  syncPending(batches: readonly PendingConsultBatch[]): void
  closeBatch(batchId: string): void
  setHovered(hovered: boolean): void
  toggleItem(itemId: string): void
  toggleExpand(itemId: string): void
  approveNow(): void
  rejectAll(): void
  reset(): void
}

function normalizeDurationMs(raw?: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(MIN_COUNTDOWN_MS, Math.round(raw))
  }
  return DEFAULT_CONSULT_CONFIRM_MS
}

export function createConsultConfirmFlow(options: ConsultConfirmFlowOptions): ConsultConfirmFlowController {
  const timers: ConsultConfirmTimers = options.timers ?? {
    set: (fn, ms) => globalThis.setTimeout(fn, ms),
    clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
  }
  const now = options.now ?? (() => Date.now())
  const { ports } = options

  let state: ConsultConfirmFlowState = IDLE_CONSULT_CONFIRM_STATE
  const queue: Array<{ batch: PendingConsultBatch; fromSync: boolean }> = []
  const listeners = new Set<() => void>()
  let timerHandle: unknown = undefined

  const emit = (next: ConsultConfirmFlowState): void => {
    state = next
    options.onChange?.(state)
    for (const listener of listeners) listener()
  }

  const clearTimer = (): void => {
    if (timerHandle === undefined) return
    const handle = timerHandle
    timerHandle = undefined
    timers.clear(handle)
  }

  const armTimer = (batchId: string, ms: number): void => {
    clearTimer()
    const delay = Math.max(0, Math.round(ms))
    timerHandle = timers.set(() => {
      timerHandle = undefined
      if (!state.active || state.active.batch.batchId !== batchId || state.active.hovered) return
      settleActive('timeout')
    }, delay)
  }

  const safePause = (batchId: string, paused: boolean): void => {
    if (!ports.pauseConfirm) return
    try {
      void Promise.resolve(ports.pauseConfirm(batchId, paused)).catch(() => {})
    } catch {
      // ignore bridge errors during unload
    }
  }

  const safeResolve = (resolution: ConsultConfirmResolution): void => {
    try {
      void Promise.resolve(ports.resolveConfirm(resolution)).catch(() => {})
    } catch {
      // ignore bridge errors during unload
    }
  }

  const activateNext = (): void => {
    clearTimer()
    while (queue.length > 0) {
      const nextEntry = queue.shift()!
      if (!nextEntry.batch.items.length) continue
      const durationMs = normalizeDurationMs(nextEntry.batch.timeoutMs)
      let remainingMs = durationMs
      if (nextEntry.fromSync && typeof nextEntry.batch.createdAt === 'number' && nextEntry.batch.createdAt > 0) {
        const elapsed = Math.max(0, now() - nextEntry.batch.createdAt)
        remainingMs = Math.max(Math.min(durationMs, MIN_SYNC_REMAINING_MS), durationMs - elapsed)
      }
      const deadlineAt = now() + remainingMs
      const active: ActiveConsultConfirmBatch = {
        batch: nextEntry.batch,
        checkedIds: nextEntry.batch.items.map((item) => item.itemId),
        expandedIds: [],
        durationMs,
        remainingMs,
        deadlineAt,
        hovered: false
      }
      emit({ active, queuedCount: queue.length })
      armTimer(nextEntry.batch.batchId, remainingMs)
      return
    }
    if (state.active !== null || state.queuedCount !== 0) {
      emit(IDLE_CONSULT_CONFIRM_STATE)
    }
  }

  const settleActive = (mode: 'manual' | 'timeout' | 'reject_all'): void => {
    const active = state.active
    if (!active) return
    const { batch, checkedIds } = active
    const checkedSet = new Set(checkedIds)
    const allIds = batch.items.map((item) => item.itemId)
    const approvedItemIds = mode === 'reject_all' ? [] : allIds.filter((id) => checkedSet.has(id))
    const rejectedItemIds = mode === 'reject_all' ? allIds : allIds.filter((id) => !checkedSet.has(id))
    const reason: ConsultConfirmResolution['reason'] =
      mode === 'reject_all'
        ? 'reject_all'
        : approvedItemIds.length === 0
          ? 'reject_all'
          : mode

    clearTimer()
    activateNext()
    safeResolve({
      batchId: batch.batchId,
      approvedItemIds,
      rejectedItemIds,
      reason
    })
  }

  const updateActiveBatchInPlace = (batch: PendingConsultBatch): void => {
    const active = state.active
    if (!active || active.batch.batchId !== batch.batchId) return
    if (!batch.items.length) {
      activateNext()
      return
    }
    const prevIds = new Set(active.batch.items.map((item) => item.itemId))
    const nextIds = new Set(batch.items.map((item) => item.itemId))
    const checkedSet = new Set(active.checkedIds.filter((id) => nextIds.has(id)))
    for (const item of batch.items) {
      if (!prevIds.has(item.itemId)) checkedSet.add(item.itemId)
    }
    const checkedIds = batch.items.map((item) => item.itemId).filter((id) => checkedSet.has(id))
    const expandedIds = active.expandedIds.filter((id) => nextIds.has(id))
    emit({
      active: {
        ...active,
        batch,
        checkedIds,
        expandedIds
      },
      queuedCount: queue.length
    })
  }

  return {
    getState: () => state,

    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    enqueueBatch: (batch, opts) => {
      if (!batch || !batch.batchId) return
      if (state.active?.batch.batchId === batch.batchId) {
        updateActiveBatchInPlace(batch)
        return
      }
      const queuedIdx = queue.findIndex((entry) => entry.batch.batchId === batch.batchId)
      if (queuedIdx >= 0) {
        if (!batch.items.length) {
          queue.splice(queuedIdx, 1)
          emit({ active: state.active, queuedCount: queue.length })
        } else {
          queue[queuedIdx] = { batch, fromSync: Boolean(opts?.fromSync) }
        }
        return
      }
      if (!batch.items.length) return
      queue.push({ batch, fromSync: Boolean(opts?.fromSync) })
      if (!state.active) {
        activateNext()
      } else {
        emit({ active: state.active, queuedCount: queue.length })
      }
    },

    syncPending: (batches) => {
      for (const batch of batches) {
        if (!batch || !batch.batchId || !batch.items.length) continue
        if (state.active?.batch.batchId === batch.batchId) continue
        if (queue.some((entry) => entry.batch.batchId === batch.batchId)) continue
        queue.push({ batch, fromSync: true })
      }
      if (!state.active && queue.length > 0) {
        activateNext()
      } else if (state.active && state.queuedCount !== queue.length) {
        emit({ active: state.active, queuedCount: queue.length })
      }
    },

    closeBatch: (batchId) => {
      if (!batchId) return
      if (state.active?.batch.batchId === batchId) {
        activateNext()
        return
      }
      const idx = queue.findIndex((entry) => entry.batch.batchId === batchId)
      if (idx >= 0) {
        queue.splice(idx, 1)
        emit({ active: state.active, queuedCount: queue.length })
      }
    },

    setHovered: (hovered) => {
      const active = state.active
      if (!active || active.hovered === hovered) return
      const batchId = active.batch.batchId
      if (hovered) {
        const remainingMs = active.deadlineAt !== null ? Math.max(0, active.deadlineAt - now()) : active.remainingMs
        clearTimer()
        emit({
          active: {
            ...active,
            hovered: true,
            remainingMs,
            deadlineAt: null
          },
          queuedCount: queue.length
        })
        safePause(batchId, true)
      } else {
        const remainingMs = Math.max(0, active.remainingMs)
        const deadlineAt = now() + remainingMs
        emit({
          active: {
            ...active,
            hovered: false,
            remainingMs,
            deadlineAt
          },
          queuedCount: queue.length
        })
        safePause(batchId, false)
        armTimer(batchId, remainingMs)
      }
    },

    toggleItem: (itemId) => {
      const active = state.active
      if (!active) return
      if (!active.batch.items.some((item) => item.itemId === itemId)) return
      const exists = active.checkedIds.includes(itemId)
      const checkedIds = exists
        ? active.checkedIds.filter((id) => id !== itemId)
        : active.batch.items.map((item) => item.itemId).filter((id) => id === itemId || active.checkedIds.includes(id))
      emit({
        active: { ...active, checkedIds },
        queuedCount: queue.length
      })
    },

    toggleExpand: (itemId) => {
      const active = state.active
      if (!active) return
      if (!active.batch.items.some((item) => item.itemId === itemId)) return
      const exists = active.expandedIds.includes(itemId)
      const expandedIds = exists
        ? active.expandedIds.filter((id) => id !== itemId)
        : [...active.expandedIds, itemId]
      emit({
        active: { ...active, expandedIds },
        queuedCount: queue.length
      })
    },

    approveNow: () => {
      const active = state.active
      if (!active || active.checkedIds.length === 0) return
      settleActive('manual')
    },

    rejectAll: () => {
      if (!state.active) return
      settleActive('reject_all')
    },

    reset: () => {
      clearTimer()
      queue.length = 0
      if (state.active !== null || state.queuedCount !== 0) {
        emit(IDLE_CONSULT_CONFIRM_STATE)
      }
    }
  }
}
