// 无痕浏览器 IPC。入参校验在此完成；错误信息不得回显代理地址。
import { ipcMain } from 'electron'
import { parseId } from '../ipc-validation'
import { parsePrivateLaunchInput } from '../private-browser/input'
import type { IpcContext } from './context'

export function registerPrivateBrowserIpc(ctx: IpcContext) {
  const service = () => {
    if (!ctx.privateBrowser) throw new Error('无痕浏览器不可用')
    return ctx.privateBrowser
  }
  ipcMain.handle('private-browser:get-state', () => service().snapshot())
  ipcMain.handle('private-browser:launch', (_e, input: unknown) => service().launch(parsePrivateLaunchInput(input)))
  ipcMain.handle('private-browser:close', (_e, id: unknown) => service().close(parseId(id, 'id')))
  ipcMain.handle('private-browser:retry-cleanup', (_e, id: unknown) => service().retryCleanup(parseId(id, 'id')))
  ipcMain.handle('private-browser:install-engine', () => service().installEngine())
  ipcMain.handle('private-browser:cancel-install', () => service().cancelInstall())
  ipcMain.handle('private-browser:remove-engine', () => service().removeEngine())
}
