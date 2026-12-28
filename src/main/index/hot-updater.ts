// 热更装配（§5.1 UpdaterDeps 注入；index.ts initMain 的 HotUpdater 构造段落搬迁）：
// relaunch 参数处理、壳通道专用退出在这里接线。
// runner / settings 是 index.ts 会重新赋值的模块级变量：经取值函数在调用时读取；
// quitting 的写回经 markQuitting 回调（变量所有权仍在 index.ts）。
import { app } from 'electron'
import type { BrowserWindow } from 'electron'
import path from 'node:path'
import { HotUpdater } from '../hot/updater'
import type { TaskRunner } from '../runner'
import type { AppSettings } from '../../shared/types'

export function createHotUpdater(deps: {
  getWindow: () => BrowserWindow | null
  /** 空闲门控（§7.4：runner.isIdle 单点，automation 已入管线） */
  getRunner: () => Pick<TaskRunner, 'isIdle' | 'describeBusyReasons'>
  getSettings: () => AppSettings
  /** 真正退出置位：写回 index.ts 的 quitting 模块变量 */
  markQuitting: () => void
}): HotUpdater {
  return new HotUpdater({
    getWindow: deps.getWindow,
    isMainIdle: () => deps.getRunner().isIdle(),
    getBusyReasons: () => deps.getRunner().describeBusyReasons(),
    relaunchForUpdate: (version) => {
      deps.markQuitting()
      // 剥离上一轮热更参数再补新值：逐轮累积会让后续实例带着一堆陈旧的
      // --agentdeck-hot-applied/--relaunch-retry 启动，干扰取锁重试环与状态上报
      const stale = new Set(['--agentdeck-hot-applied', '--agentdeck-relaunch-retry', '--agentdeck-hot-fallback'])
      const cleanArgs: string[] = []
      const rest = process.argv.slice(1)
      for (let i = 0; i < rest.length; i++) {
        if (stale.has(rest[i])) {
          if (rest[i] === '--agentdeck-hot-applied') i++ // 跳过其版本值参数
          continue
        }
        cleanArgs.push(rest[i])
      }
      app.relaunch({ args: [...cleanArgs, '--agentdeck-hot-applied', version, '--agentdeck-relaunch-retry'] })
      app.quit()
    },
    settings: deps.getSettings,
    getUserDataDir: () => app.getPath('userData'),
    getShellVersion: () => app.getVersion(),
    getAppDir: () => (app.isPackaged ? path.dirname(process.execPath) : null),
    quitForShellUpdate: () => {
      deps.markQuitting()
      app.quit()
    }
  })
}
