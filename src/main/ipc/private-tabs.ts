// 无痕侧栏 IPC。只接受主窗口和独立窗口顶层页面的调用；错误信息不得回显网址和代理地址。
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { PrivateTabCommand, PrivateViewBounds } from '../../shared/private-tabs'
import { parseId } from '../ipc-validation'
import { parsePrivateProxy } from '../private-browser/input'
import type { IpcContext } from './context'

const COMMANDS: readonly PrivateTabCommand[] = ['back', 'forward', 'reload', 'stop']

function parseBounds(value: unknown): PrivateViewBounds | null {
  if (value === null) return null
  const { x, y, width, height } = (value ?? {}) as Record<string, unknown>
  const numbers = [x, y, width, height]
  if (!numbers.every((item) => typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 20_000)) {
    throw new Error('显示区域无效')
  }
  const [left, top, w, h] = numbers as number[]
  return { x: left, y: top, width: w, height: h }
}

export function registerPrivateTabsIpc(ctx: IpcContext) {
  const service = (event: IpcMainInvokeEvent) => {
    if (!ctx.privateTabs) throw new Error('无痕侧栏不可用')
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !ctx.privateTabs.accepts(event.sender)) {
      throw new Error('无痕侧栏不接受这个窗口的调用')
    }
    return ctx.privateTabs
  }
  ipcMain.handle('private-tabs:get-state', (e) => service(e).snapshot())
  ipcMain.handle('private-tabs:new-tab', (e) => service(e).newTab())
  ipcMain.handle('private-tabs:navigate', (e, value: unknown) => {
    const input = (value ?? {}) as Record<string, unknown>
    if (typeof input.address !== 'string' || input.address.length > 8192) throw new Error('请输入网址')
    return service(e).navigate({
      tabId: parseId(input.tabId, 'tabId'),
      address: input.address,
      ...(input.proxy === undefined ? {} : { proxy: parsePrivateProxy(input.proxy) })
    })
  })
  ipcMain.handle('private-tabs:select', (e, id: unknown) => service(e).select(parseId(id, 'tabId')))
  ipcMain.handle('private-tabs:command', (e, id: unknown, command: unknown) => {
    if (!COMMANDS.includes(command as PrivateTabCommand)) throw new Error('未知操作')
    service(e).command(parseId(id, 'tabId'), command as PrivateTabCommand)
  })
  ipcMain.handle('private-tabs:close-tab', (e, id: unknown) => service(e).closeTab(parseId(id, 'tabId')))
  ipcMain.handle('private-tabs:close-all', (e) => service(e).closeAll())
  ipcMain.handle('private-tabs:set-bounds', (e, bounds: unknown) => service(e).setBounds(e.sender, parseBounds(bounds)))
  ipcMain.handle('private-tabs:capture', (e) => service(e).capture())
  ipcMain.handle('private-tabs:set-host', (e, host: unknown) => {
    if (host !== 'panel' && host !== 'window') throw new Error('未知位置')
    return service(e).setHost(host)
  })
}
