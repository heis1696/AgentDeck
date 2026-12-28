// Git 工作台装配（index.ts initMain 的 GitWorkbenchService 构造段落搬迁）：
// 凭据加密（safeStorage）与 AI 只读后端在这里接线。
// store / issueStore / runner / agents / presets / settings 是 index.ts 会重新赋值的模块级变量：
// 服务实例依赖在装配时经取值函数读取；agents / presets / zcode 路径经取值函数在调用时读取。
import { safeStorage, shell } from 'electron'
import type { Agent } from '../agents'
import type { ApiPreset } from '../presets'
import { GitWorkbenchService } from '../git-ui'
import { createGitAiReadOnlyBackends } from '../git-ui/ai'
import type { CreateTaskInput } from '../ipc/register'
import type { IssueStore } from '../issue-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'
import type { RunTrigger, Task } from '../../shared/types'

export function createGitWorkbenchService(deps: {
  getStore: () => TaskStore
  getIssueStore: () => IssueStore
  getRunner: () => TaskRunner
  userDataDir: string
  recentDirs: () => Promise<string[]>
  getAgents: () => Agent[]
  getPresets: () => ApiPreset[]
  /** zcode 后端路径：settings.nodePath / settings.zcodePath 在调用时读取 */
  getZcodePaths: () => { nodePath: string; zcodePath: string }
  createTask: (input: CreateTaskInput, trigger?: RunTrigger) => Task
}): GitWorkbenchService {
  return new GitWorkbenchService({
    store: deps.getStore(),
    issueStore: deps.getIssueStore(),
    runner: deps.getRunner(),
    userData: deps.userDataDir,
    recentDirs: deps.recentDirs,
    trashItem: file => shell.trashItem(file),
    showItemInFolder: file => shell.showItemInFolder(file),
    openPath: dir => shell.openPath(dir),
    credentialCrypto: {
      isEncryptionAvailable: () => {
        try { return safeStorage.isEncryptionAvailable() } catch { return false }
      },
      encrypt: (plain: string) => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用')
        return `enc:${safeStorage.encryptString(plain).toString('base64')}`
      },
      decrypt: (cipher: string) => {
        if (!cipher.startsWith('enc:') || !safeStorage.isEncryptionAvailable()) return ''
        try { return safeStorage.decryptString(Buffer.from(cipher.slice(4), 'base64')) } catch { return '' }
      }
    },
    ai: {
      get agents() { return deps.getAgents() },
      get presets() { return deps.getPresets() },
      readOnlyBackends: createGitAiReadOnlyBackends(deps.getZcodePaths),
      createTask: deps.createTask,
      enqueueTask: task => deps.getRunner().enqueue(task)
    }
  })
}
