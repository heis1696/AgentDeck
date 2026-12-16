import { ipcMain } from 'electron'
import { isBorrowGrant, type BorrowItemDecision } from '../../shared/borrow'
import { assertKeys, parseId, record } from '../ipc-validation'
import type { IpcContext } from './context'

function parseBorrowDecisions(value: unknown): BorrowItemDecision[] {
  if (!Array.isArray(value) || value.length > 50) {
    throw new Error('decisions 必须是数组（最多 50 条）')
  }
  return value.map((raw, idx) => {
    const rec = record(raw, `decisions[${idx}]`)
    assertKeys(rec, ['itemId', 'approved', 'grant', 'note'], `decisions[${idx}]`)
    const itemId = parseId(rec.itemId, `decisions[${idx}].itemId`)
    if (typeof rec.approved !== 'boolean') throw new Error(`decisions[${idx}].approved 必须是布尔值`)
    if (rec.grant !== undefined && !isBorrowGrant(rec.grant)) {
      throw new Error(`decisions[${idx}].grant 无效`)
    }
    if (rec.note !== undefined && typeof rec.note !== 'string') {
      throw new Error(`decisions[${idx}].note 必须是字符串`)
    }
    return {
      itemId,
      approved: rec.approved,
      ...(rec.grant ? { grant: rec.grant } : {}),
      ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim() } : {})
    }
  })
}

export function registerBorrowIpc(ctx: IpcContext) {
  ipcMain.handle('borrows:list', (_e, parentTaskId: unknown) => {
    if (!ctx.borrowService) return []
    const pid = parentTaskId === undefined ? undefined : parseId(parentTaskId, 'parentTaskId')
    return ctx.borrowService.list(pid)
  })
  ipcMain.handle('borrows:get', (_e, borrowId: unknown) => {
    if (!ctx.borrowService) return null
    return ctx.borrowService.get(parseId(borrowId, 'borrowId')) ?? null
  })
  ipcMain.handle('borrows:approval-pending', () => {
    if (!ctx.borrowService) return []
    return ctx.borrowService.listPendingBatches()
  })
  ipcMain.handle('borrows:approval-resolve', (_e, raw: unknown) => {
    if (!ctx.borrowService) return { ok: false, error: '编外借调服务未就绪' }
    const input = record(raw, '编外借调审批决议')
    assertKeys(input, ['batchId', 'decisions', 'reason'], '编外借调审批决议')
    const batchId = parseId(input.batchId, 'batchId')
    const decisions = parseBorrowDecisions(input.decisions)
    const reason = input.reason === 'manual' || input.reason === 'reject_all' || input.reason === 'cancelled'
      ? input.reason
      : undefined
    const ok = ctx.borrowService.resolveApprovalBatch({
      batchId,
      decisions,
      ...(reason ? { reason } : {})
    })
    return { ok }
  })
}
