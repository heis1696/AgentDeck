// 浏览器 IPC。只接受主窗口和独立窗口顶层页面的调用；错误信息不得回显网址和代理地址。
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { EmbeddedBrowserCommand, EmbeddedViewBounds } from '../../shared/browser/embedded'
import { parseId } from '../ipc-validation'
import { parseExternalProxy } from '../browser/external/input'
import type { IpcContext } from './context'

const COMMANDS: readonly EmbeddedBrowserCommand[] = ['back', 'forward', 'reload', 'stop']

function parseBounds(value: unknown): EmbeddedViewBounds | null {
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
    if (!ctx.privateTabs) throw new Error('浏览器不可用')
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !ctx.privateTabs.accepts(event.sender)) {
      throw new Error('浏览器不接受这个窗口的调用')
    }
    return ctx.privateTabs
  }
  ipcMain.handle('private-tabs:get-state', (e) => service(e).snapshot(e.sender))
  ipcMain.handle('private-tabs:new-tab', (e, auto: unknown) => service(e).newTab(e.sender, auto === true))
  ipcMain.handle('private-tabs:navigate', (e, value: unknown) => {
    const input = (value ?? {}) as Record<string, unknown>
    if (typeof input.address !== 'string' || input.address.length > 8192) throw new Error('请输入网址')
    return service(e).navigate({
      tabId: parseId(input.tabId, 'tabId'),
      address: input.address,
      ...(input.proxy === undefined ? {} : { proxy: parseExternalProxy(input.proxy) })
    })
  })
  ipcMain.handle('private-tabs:select', (e, id: unknown) => service(e).select(parseId(id, 'tabId')))
  ipcMain.handle('private-tabs:command', (e, id: unknown, command: unknown) => {
    if (!COMMANDS.includes(command as EmbeddedBrowserCommand)) throw new Error('未知操作')
    service(e).command(parseId(id, 'tabId'), command as EmbeddedBrowserCommand)
  })
  ipcMain.handle('private-tabs:close-tab', (e, id: unknown) => service(e).closeTab(parseId(id, 'tabId')))
  ipcMain.handle('private-tabs:close-all', (e) => service(e).closeAll())
  ipcMain.handle('private-tabs:set-bounds', (e, bounds: unknown) => service(e).setBounds(e.sender, parseBounds(bounds)))
  ipcMain.handle('private-tabs:capture', (e) => service(e).capture(e.sender))
  ipcMain.handle('private-tabs:detach-tab', (e, id: unknown, atCursor: unknown) => service(e).detachTab(parseId(id, 'tabId'), atCursor === true))
  ipcMain.handle('private-tabs:attach-all', (e) => service(e).attachAll(e.sender))
  ipcMain.handle('private-tabs:set-tab-agent-shared', (e, id: unknown, shared: unknown) => {
    if (typeof shared !== 'boolean') throw new Error('shared 必须是布尔值')
    service(e).setTabAgentShared(parseId(id, 'tabId'), shared)
  })
}
