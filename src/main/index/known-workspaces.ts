// 近期工作区名单（index.ts initMain 的 pickedWorkspaces / loadWorkspaceFile / rememberPickedWorkspace /
// recentDirs 段落搬迁）：pickedWorkspaces 内存名单与持久化文件读写归本模块所有。
// mainWindow / store / goalStore / automationStore 是 index.ts 会重新赋值的模块级变量：
// 经取值函数在调用时读取，不按值传入。
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { atomicWriteJson, readJsonFile } from '../persistence'
import { sharedPathKey } from '../../shared/path-key'
import type { AutomationStore } from '../automation-store'
import type { GoalStore } from '../goal-store'
import type { TaskStore } from '../store'

export function createKnownWorkspaces(deps: {
  userDataDir: string
  getMainWindow: () => BrowserWindow | null
  getStore: () => TaskStore
  getGoalStore: () => GoalStore
  getAutomationStore: () => AutomationStore
}): {
  rememberPickedWorkspace: (dir: string) => Promise<void>
  recentDirs: () => Promise<string[]>
} {
  const knownFile = path.join(deps.userDataDir, 'git-known-workspaces.json')
  const legacyAllowedFile = path.join(deps.userDataDir, 'git-allowed-workspaces.json')
  const pickedWorkspaces = new Map<string, { dir: string; realDir: string }>()
  const addDirs = (dirs: Map<string, string>, values: unknown) => {
    if (!Array.isArray(values)) return
    for (const dir of values) {
      if (typeof dir === 'string' && path.isAbsolute(dir)) dirs.set(sharedPathKey(dir), dir)
    }
  }
  const addVerifiedDirs = (dirs: Map<string, string>, values: unknown) => {
    if (!Array.isArray(values)) return false
    let found = false
    for (const dir of values) {
      if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue
      try { fs.realpathSync(dir) } catch { continue }
      dirs.set(sharedPathKey(dir), dir)
      found = true
    }
    return found
  }
  const loadWorkspaceFile = (file: string) => {
    let saved: unknown
    try {
      saved = readJsonFile<unknown>(file, [])
    } catch { return 0 }
    if (!Array.isArray(saved)) return 0
    let accepted = 0
    for (const item of saved) {
      const dir = typeof item === 'string' ? item : item?.dir
      if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue
      const recordedReal = typeof item === 'string' ? undefined : item.realDir
      if (recordedReal !== undefined && (typeof recordedReal !== 'string' || !path.isAbsolute(recordedReal))) continue
      const key = sharedPathKey(dir)
      if (pickedWorkspaces.has(key)) continue
      try {
        const currentReal = fs.realpathSync(dir)
        if (recordedReal && sharedPathKey(currentReal) !== sharedPathKey(recordedReal)) continue
        pickedWorkspaces.set(key, { dir, realDir: currentReal })
        accepted++
      } catch {}
    }
    return accepted
  }
  loadWorkspaceFile(knownFile)
  if (loadWorkspaceFile(legacyAllowedFile) > 0) {
    try { atomicWriteJson(knownFile, [...pickedWorkspaces.values()]) } catch {}
  }
  const rememberPickedWorkspace = async (dir: string) => {
    if (!dir || !path.isAbsolute(dir)) return
    try {
      const realDir = fs.realpathSync(dir)
      pickedWorkspaces.set(sharedPathKey(dir), { dir, realDir })
      atomicWriteJson(knownFile, [...pickedWorkspaces.values()])
    } catch {}
  }
  const recentDirs = async () => {
    const dirs = new Map<string, string>()
    for (const entry of pickedWorkspaces.values()) {
      try {
        if (sharedPathKey(fs.realpathSync(entry.dir)) === sharedPathKey(entry.realDir)) {
          dirs.set(sharedPathKey(entry.dir), entry.dir)
        }
      } catch {}
    }
    const mainWindow = deps.getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      const contents = mainWindow.webContents
      const script = `(() => {
        const current = localStorage.getItem('agentdeck:workspace-dir')
        let recent = []
        try { recent = JSON.parse(localStorage.getItem('agentdeck:recent-workspaces') || '[]') } catch {}
        return [current, ...(Array.isArray(recent) ? recent : [])]
      })()`
      let isolatedValid = false
      try {
        const saved = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: script }])
        isolatedValid = addVerifiedDirs(dirs, saved)
      } catch {}
      if (!isolatedValid) {
        try { addVerifiedDirs(dirs, await contents.executeJavaScript(script)) } catch {}
      }
    }
    addDirs(dirs, deps.getGoalStore().list().map(goal => goal.workdir))
    addDirs(dirs, deps.getAutomationStore().list().map(automation => automation.workdir))
    addDirs(dirs, deps.getStore().list().map(task => task.worktree?.repoDir || task.workdir))
    return [...dirs.values()]
  }
  return { rememberPickedWorkspace, recentDirs }
}
