// agy CLI 账号快捷切换的 IPC 面（agy-account:*）：手动触发的登录态切换，官方命令路线。
// 边界与 backends/agy-account.ts 一致：不读写 agy 凭据存储、不注入 token、不自动轮换；
// 每次切换需要用户在浏览器完成一次 Google 授权（主进程代开带 login_hint 的授权页）。
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import type { AgyAccountStatus } from '../../shared/subscriptions'
import { AgyAccountManager, withLoginHint } from '../backends/agy-account'
import { parseId } from '../ipc-validation'
import type { IpcContext } from './context'

/** 切换启动前的 targetEmail 校验：字符串或 undefined、≤254、含 @（仅用于 login_hint 与展示） */
export function parseAgyTargetEmail(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('targetEmail 必须是字符串')
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 254) throw new Error('targetEmail 过长（邮箱上限 254 字符）')
  if (!trimmed.includes('@')) throw new Error('targetEmail 必须是邮箱地址')
  return trimmed
}

/** 运行中守卫的最小结构视图（Task/Agent 的字段子集，便于 smoke 直连） */
interface GuardTask { id: string; title: string; status: string; backend: string; agentId?: string }
interface GuardAgent { id: string; backend: string }

/** 找出正在运行且会用到 agy 的任务：任务 backend 直连 agy，或其队员的 backend 为 agy */
export function findRunningAgyTask(tasks: readonly GuardTask[], agents: readonly GuardAgent[]): GuardTask | null {
  const agyAgentIds = new Set(agents.filter((agent) => agent.backend === 'agy').map((agent) => agent.id))
  return tasks.find((task) => task.status === 'running' && (task.backend === 'agy' || (task.agentId !== undefined && agyAgentIds.has(task.agentId)))) ?? null
}

/** 账号状态变化广播（agy-account:changed）：payload 只含 installed/email，不含任何凭据 */
export function broadcastAgyAccountStatus(status: AgyAccountStatus): void {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('agy-account:changed', status)
}

export function registerAgyAccountIpc(ctx: IpcContext) {
  const manager = ctx.agyAccounts ?? new AgyAccountManager({ onChange: broadcastAgyAccountStatus })

  ipcMain.handle('agy-account:status', () => manager.status())
  ipcMain.handle('agy-account:switch-start', async (_e, targetEmail?: unknown) => {
    const target = parseAgyTargetEmail(targetEmail)
    // 运行中任务守卫：agy 登录态切换会 logout 当前账号，运行中的 agy 任务会被打断
    const running = findRunningAgyTask(ctx.store.list(), ctx.agents)
    if (running) throw new Error(`有 agy 任务正在运行（${running.title || running.id}），请等其结束后再切换`)
    const view = await manager.startSwitch(target)
    if (view.state === 'awaiting_code' && view.authUrl) {
      // 主进程代开授权页（追加 login_hint 预选目标账号）；打开失败不阻断，视图仍带 authUrl 供用户自行复制
      void shell.openExternal(withLoginHint(view.authUrl, view.targetEmail)).catch(() => {})
    }
    return view
  })
  ipcMain.handle('agy-account:switch-submit', (_e, sessionId: unknown, code: unknown) => {
    const id = parseId(sessionId, 'sessionId')
    if (typeof code !== 'string' || !code.trim()) throw new Error('授权码不能为空')
    if (code.length > 4096) throw new Error('授权码过长')
    return manager.submitCode(id, code)
  })
  ipcMain.handle('agy-account:switch-cancel', (_e, sessionId: unknown) => manager.cancel(parseId(sessionId, 'sessionId')))
  // 应用退出前清理残留登录进程与定时器（惯例同 index.ts 的 before-quit 集中清理）
  app.once('before-quit', () => manager.dispose())
}
