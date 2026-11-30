import { ipcMain } from 'electron'
import { parseId } from '../ipc-validation'
import type { IpcContext } from './context'

export function registerCouncilIpc(ctx: IpcContext) {
  ipcMain.handle('councils:list', (_e, parentTaskId: unknown) => {
    if (!ctx.innerCouncil) return []
    const pid = parentTaskId === undefined ? undefined : parseId(parentTaskId, 'parentTaskId')
    return ctx.innerCouncil.list(pid)
  })
  ipcMain.handle('councils:get', (_e, councilId: unknown) => {
    if (!ctx.innerCouncil) return null
    return ctx.innerCouncil.get(parseId(councilId, 'councilId')) ?? null
  })
  ipcMain.handle('councils:cancel', async (_e, councilId: unknown) => {
    if (!ctx.innerCouncil) return { ok: false, error: '脑内会议服务未就绪' }
    return ctx.innerCouncil.cancelCouncil(parseId(councilId, 'councilId'))
  })
}
