import { ipcMain } from 'electron'
import { assertKeys, parseId, record } from '../ipc-validation'
import type { IpcContext } from './context'

function parseStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 50 || !value.every((v) => typeof v === 'string' && Boolean(v.trim()))) {
    throw new Error(`${label} 必须是非空字符串数组`)
  }
  return value.map((v) => v.trim())
}

export function registerConsultIpc(ctx: IpcContext) {
  ipcMain.handle('consults:list', (_e, parentTaskId: unknown) => {
    if (!ctx.consultService) return []
    const pid = parentTaskId === undefined ? undefined : parseId(parentTaskId, 'parentTaskId')
    return ctx.consultService.list(pid)
  })
  ipcMain.handle('consults:get', (_e, consultId: unknown) => {
    if (!ctx.consultService) return null
    return ctx.consultService.get(parseId(consultId, 'consultId')) ?? null
  })
  ipcMain.handle('consults:cancel', async (_e, consultId: unknown) => {
    if (!ctx.consultService) return { ok: false, error: '专项咨询服务未就绪' }
    return ctx.consultService.cancelConsult(parseId(consultId, 'consultId'))
  })
  ipcMain.handle('consults:confirm-pending', () => {
    if (!ctx.consultService) return []
    return ctx.consultService.listPendingBatches()
  })
  ipcMain.handle('consults:confirm-resolve', (_e, raw: unknown) => {
    if (!ctx.consultService) return { ok: false, error: '专项咨询服务未就绪' }
    const input = record(raw, '咨询确认决议')
    assertKeys(input, ['batchId', 'approvedItemIds', 'rejectedItemIds', 'reason'], '咨询确认决议')
    const batchId = parseId(input.batchId, 'batchId')
    const approvedItemIds = parseStringList(input.approvedItemIds, 'approvedItemIds')
    const rejectedItemIds = input.rejectedItemIds === undefined ? [] : parseStringList(input.rejectedItemIds, 'rejectedItemIds')
    const reason = input.reason === 'manual' || input.reason === 'timeout' || input.reason === 'reject_all'
      ? input.reason
      : undefined
    const ok = ctx.consultService.resolveConfirmBatch({
      batchId,
      approvedItemIds,
      rejectedItemIds,
      ...(reason ? { reason } : {})
    })
    return { ok }
  })
  ipcMain.handle('consults:confirm-pause', (_e, raw: unknown) => {
    if (!ctx.consultService) return { ok: false }
    const input = record(raw, '咨询确认暂停')
    assertKeys(input, ['batchId', 'paused'], '咨询确认暂停')
    const batchId = parseId(input.batchId, 'batchId')
    if (typeof input.paused !== 'boolean') throw new Error('paused 必须是布尔值')
    return { ok: ctx.consultService.setConfirmPaused(batchId, input.paused) }
  })
}
