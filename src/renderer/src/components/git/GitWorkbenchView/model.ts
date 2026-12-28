// 仓库视图各文件共用的常量与纯函数。
import type { GitPullMode, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { sharedPathKey } from '../../../../../shared/path-key'

export const ALL_REVIEWS = '*'

export const PULL_STRATEGY_LABEL: Record<GitPullMode, string> = {
  merge: '智能合并',
  'manual-merge': '手动合并',
  rebase: '变基更新',
  'ff-only': '仅快进'
}

export function changeCount(status: GitWorkbenchStatus) {
  return status.staged.length + status.unstaged.length + status.untracked.length + status.conflictFiles.length
}

export function inRepo(dir: string, repoDir: string) {
  const root = sharedPathKey(repoDir)
  const key = sharedPathKey(dir)
  return !!root && (key === root || key.startsWith(root) && (/[\\/]$/.test(root) || /[\\/]/.test(key[root.length])))
}
