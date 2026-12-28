// Git 工作台的 localStorage 键与读取函数：只做读取和缺省值兜底。
import type { GitOpenTarget, GitPullMode } from '../../../../../shared/git-ui'

export const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
export const addedReposKey = 'agentdeck:git-workbench:added-repos'
export const pullModeKey = 'agentdeck:git-workbench:pull-mode'
export const autoResolveKey = 'agentdeck:git-workbench:auto-resolve-conflict'
export const sidebarCollapsedKey = 'agentdeck:git-workbench:sidebar-collapsed'

export function readPullMode(): GitPullMode {
  try {
    const saved = window.localStorage.getItem(pullModeKey)
    if (saved === 'merge' || saved === 'manual-merge' || saved === 'rebase' || saved === 'ff-only') return saved
  } catch {}
  return 'merge'
}

export function readAutoResolve(): boolean {
  try {
    return window.localStorage.getItem(autoResolveKey) === '1'
  } catch { return false }
}

export function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(sidebarCollapsedKey) === '1'
  } catch { return false }
}

export function readAddedRepos(): string[] {
  try {
    const dirs: unknown = JSON.parse(window.localStorage.getItem(addedReposKey) || '[]')
    return Array.isArray(dirs) ? dirs.filter(dir => typeof dir === 'string' && dir.trim()).slice(0, 200) : []
  } catch { return [] }
}

export function restoreRepo(): GitOpenTarget | null {
  try {
    const dir = window.localStorage.getItem(selectedRepoKey)
    return dir?.trim() ? { dir } : null
  } catch { return null }
}
