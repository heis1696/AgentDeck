// 指纹浏览器 IPC。只接受主窗口顶层页面的调用：快照含代理地址，操作能删除数据。入参校验在此完成；错误信息不得回显代理地址。
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { parseId } from '../ipc-validation'
import { parseFingerprintEnvironmentInput, parseManagedEngineId, parseIncognitoLaunchInput } from '../browser/external/input'
import type { IpcContext } from './context'

export function registerPrivateBrowserIpc(ctx: IpcContext) {
  const service = (event: IpcMainInvokeEvent) => {
    if (!ctx.privateBrowser) throw new Error('指纹浏览器不可用')
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.sender !== ctx.getWindow()?.webContents) {
      throw new Error('指纹浏览器不接受这个窗口的调用')
    }
    return ctx.privateBrowser
  }
  ipcMain.handle('private-browser:get-state', (e) => service(e).snapshot())
  ipcMain.handle('private-browser:launch', (e, input: unknown) => service(e).launch(parseIncognitoLaunchInput(input)))
  ipcMain.handle('private-browser:close', (e, id: unknown) => service(e).close(parseId(id, 'id')))
  ipcMain.handle('private-browser:retry-cleanup', (e, id: unknown) => service(e).retryCleanup(parseId(id, 'id')))
  ipcMain.handle('private-browser:install-engine', (e, id: unknown) => service(e).installEngine(parseManagedEngineId(id)))
  ipcMain.handle('private-browser:cancel-install', (e, id: unknown) => service(e).cancelInstall(parseManagedEngineId(id)))
  ipcMain.handle('private-browser:remove-engine', (e, id: unknown) => service(e).removeEngine(parseManagedEngineId(id)))
  ipcMain.handle('private-browser:create-environment', (e, input: unknown) => service(e).createEnvironment(parseFingerprintEnvironmentInput(input)))
  ipcMain.handle('private-browser:update-environment', (e, id: unknown, input: unknown) => service(e).updateEnvironment(parseId(id, 'id'), parseFingerprintEnvironmentInput(input)))
  ipcMain.handle('private-browser:renew-fingerprint', (e, id: unknown) => service(e).renewFingerprint(parseId(id, 'id')))
  ipcMain.handle('private-browser:clear-environment', (e, id: unknown) => service(e).clearEnvironment(parseId(id, 'id')))
  ipcMain.handle('private-browser:remove-environment', (e, id: unknown) => service(e).removeEnvironment(parseId(id, 'id')))
  ipcMain.handle('private-browser:launch-environment', (e, id: unknown) => service(e).launchEnvironment(parseId(id, 'id')))
}
