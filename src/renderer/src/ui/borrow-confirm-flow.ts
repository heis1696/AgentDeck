// 编外借调人工审批条（BorrowConfirmBar）纯 TS 状态机（零 React / DOM / 定时器依赖）：
// - 严守「必须人工审批、零倒计时自动放行」原则：绝不自动批准任何编外借调；
// - 同回合多条借调合并为单张批次卡，支持独立勾选与独立选择授权效力（once / add_consultant / add_subordinate）；
// - 支持跨批次 FIFO 排队、窗口重挂载冷同步（syncPending）与主进程广播关闭（closeBatch）。
import type {
  BorrowApprovalResolution,
  BorrowGrant,
  PendingBorrowBatch,
  PendingBorrowItem
} from '../../../shared/borrow'

export interface ActiveBorrowApprovalBatch {
  readonly batch: PendingBorrowBatch
  readonly checkedIds: readonly string[]
  readonly grants: Readonly<Record<string, BorrowGrant>>
  readonly expandedIds: readonly string[]
}

export interface BorrowConfirmFlowState {
  readonly active: ActiveBorrowApprovalBatch | null
  readonly queuedCount: number
}

export interface BorrowConfirmFlowPorts {
  readonly resolveApproval: (resolution: BorrowApprovalResolution) => unknown
}

export interface BorrowConfirmFlowController {
  getState(): BorrowConfirmFlowState
  subscribe(listener: () => void): () => void
  enqueueBatch(batch: PendingBorrowBatch): void
  syncPending(batches: readonly PendingBorrowBatch[]): void
  closeBatch(batchId: string): void
  toggleItem(itemId: string): void
  setGrant(itemId: string, grant: BorrowGrant): void
  toggleExpand(itemId: string): void
  submitApproval(): void
  rejectAll(): void
  reset(): void
}

export const IDLE_BORROW_CONFIRM_STATE: BorrowConfirmFlowState = {
  active: null,
  queuedCount: 0
}

function defaultGrantsFor(items: readonly PendingBorrowItem[]): Record<string, BorrowGrant> {
  const map: Record<string, BorrowGrant> = {}
  for (const item of items) map[item.itemId] = 'once'
  return map
}

function normalizeGrantForItem(item: PendingBorrowItem, grant: BorrowGrant): BorrowGrant {
  if (grant === 'add_consultant' && (item.mode === 'edit' || item.alreadyConsultant)) {
    return 'once'
  }
  return grant
}

export function createBorrowConfirmFlow(opts: {
  ports: BorrowConfirmFlowPorts
}): BorrowConfirmFlowController {
  const listeners = new Set<() => void>()
  const queue: PendingBorrowBatch[] = []
  let active: ActiveBorrowApprovalBatch | null = null
  let snapshot: BorrowConfirmFlowState = IDLE_BORROW_CONFIRM_STATE

  const emit = () => {
    snapshot = { active, queuedCount: queue.length }
    for (const listener of [...listeners]) {
      try { listener() } catch {}
    }
  }

  const activate = (batch: PendingBorrowBatch) => {
    active = {
      batch,
      checkedIds: batch.items.map((item) => item.itemId),
      grants: defaultGrantsFor(batch.items),
      expandedIds: []
    }
    emit()
  }

  const advance = () => {
    const next = queue.shift()
    if (next) activate(next)
    else {
      active = null
      emit()
    }
  }

  const settleActive = (approveChecked: boolean, reason: 'manual' | 'reject_all') => {
    if (!active) return
    const current = active
    const checked = new Set(current.checkedIds)
    const resolution: BorrowApprovalResolution = {
      batchId: current.batch.batchId,
      decisions: current.batch.items.map((item) => {
        const approved = approveChecked && checked.has(item.itemId)
        if (!approved) {
          return { itemId: item.itemId, approved: false }
        }
        const grant = normalizeGrantForItem(item, current.grants[item.itemId] ?? 'once')
        return { itemId: item.itemId, approved: true, grant }
      }),
      reason
    }
    advance()
    try {
      void Promise.resolve(opts.ports.resolveApproval(resolution)).catch(() => {})
    } catch {}
  }

  const enqueueBatch = (batch: PendingBorrowBatch) => {
    if (!batch.items.length) return
    if (active?.batch.batchId === batch.batchId) {
      const validIds = new Set(batch.items.map((item) => item.itemId))
      const nextGrants: Record<string, BorrowGrant> = {}
      for (const item of batch.items) {
        nextGrants[item.itemId] = normalizeGrantForItem(item, active.grants[item.itemId] ?? 'once')
      }
      active = {
        batch,
        checkedIds: active.checkedIds.filter((id) => validIds.has(id)),
        grants: nextGrants,
        expandedIds: active.expandedIds.filter((id) => validIds.has(id))
      }
      emit()
      return
    }
    const qIdx = queue.findIndex((b) => b.batchId === batch.batchId)
    if (qIdx >= 0) {
      queue[qIdx] = batch
      emit()
      return
    }
    if (!active) activate(batch)
    else {
      queue.push(batch)
      emit()
    }
  }

  const syncPending = (batches: readonly PendingBorrowBatch[]) => {
    for (const batch of batches) enqueueBatch(batch)
  }

  const closeBatch = (batchId: string) => {
    if (active?.batch.batchId === batchId) {
      advance()
      return
    }
    const idx = queue.findIndex((b) => b.batchId === batchId)
    if (idx >= 0) {
      queue.splice(idx, 1)
      emit()
    }
  }

  const toggleItem = (itemId: string) => {
    if (!active) return
    const exists = active.checkedIds.includes(itemId)
    active = {
      ...active,
      checkedIds: exists
        ? active.checkedIds.filter((id) => id !== itemId)
        : [...active.checkedIds, itemId]
    }
    emit()
  }

  const setGrant = (itemId: string, grant: BorrowGrant) => {
    if (!active) return
    const item = active.batch.items.find((i) => i.itemId === itemId)
    if (!item) return
    const normalized = normalizeGrantForItem(item, grant)
    active = {
      ...active,
      grants: { ...active.grants, [itemId]: normalized }
    }
    emit()
  }

  const toggleExpand = (itemId: string) => {
    if (!active) return
    const exists = active.expandedIds.includes(itemId)
    active = {
      ...active,
      expandedIds: exists
        ? active.expandedIds.filter((id) => id !== itemId)
        : [...active.expandedIds, itemId]
    }
    emit()
  }

  const submitApproval = () => {
    if (!active || active.checkedIds.length === 0) return
    settleActive(true, 'manual')
  }

  const rejectAll = () => {
    if (!active) return
    settleActive(false, 'reject_all')
  }

  const reset = () => {
    queue.length = 0
    active = null
    emit()
  }

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    enqueueBatch,
    syncPending,
    closeBatch,
    toggleItem,
    setGrant,
    toggleExpand,
    submitApproval,
    rejectAll,
    reset
  }
}
