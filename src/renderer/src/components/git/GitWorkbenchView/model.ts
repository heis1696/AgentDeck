// 仓库视图各文件共用的常量与纯函数。
import type { GitPullMode, GitRepoSummaryItem, GitWorkbenchStatus } from '../../../../../shared/git-ui'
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

/** 提取仓库目录的稳定展示名（纯路径推导，初始化前即与 repos[].name 保持一致，防止先闪路径后跳变）。 */
export function repoDisplayName(dir: string): string {
  const trimmed = (dir ?? '').trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/[\\/]+$/, '')
  if (!normalized) return trimmed
  if (/^[a-zA-Z]:$/.test(normalized)) return `${normalized}\\`
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : trimmed
}

/** 提取仓库的极简父路径副标，用于在顶栏双行身份控件稳定展示位置来源。 */
export function repoParentHint(dir: string): string {
  const trimmed = (dir ?? '').trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/[\\/]+$/, '')
  if (!normalized || /^[a-zA-Z]:$/.test(normalized)) return ''
  const sep = normalized.includes('\\') ? '\\' : '/'
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 1) return normalized.startsWith('/') ? '/' : ''
  const parentParts = parts.slice(0, -1)
  if (parentParts.length === 1) {
    if (/^[a-zA-Z]:$/.test(parentParts[0])) return `${parentParts[0]}\\`
    return normalized.startsWith('/') ? `/${parentParts[0]}` : parentParts[0]
  }
  const tail = parentParts[parentParts.length - 1]
  return normalized.startsWith('/') ? `…/${tail}` : `…${sep}${tail}`
}

/** 按路径键折叠匹配当前仓库摘要（兼容 Windows 大小写与斜杠差异）。 */
export function findMatchingRepo(repos: GitRepoSummaryItem[], dir: string): GitRepoSummaryItem | undefined {
  const key = sharedPathKey(dir)
  if (!key) return undefined
  return repos.find(repo => sharedPathKey(repo.repoDir) === key) ?? repos.find(repo => repo.repoDir === dir)
}
