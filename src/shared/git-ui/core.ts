// Git 工作台（Git Workbench）跨进程共享契约与纯解析函数。
// 零 Node / Electron 依赖：主进程、preload、渲染层与 smoke 脚本共同消费。
// Git 工作台契约基础：agent 标识、错误码与统一结果类型。

import type {
  GitConflictMarker,
  GitProxyDiagnosis,
  GitInterruptedPullDiagnosis,
  GitConflictKind,
} from './types-status'
import type { GitCredentialProvider, GitAuthFailureHint } from './types-sync'
import type { GitOpUndoConflict } from './types-oplog'

// Git 工作台（Git Workbench）跨进程共享契约与纯解析函数。
// 零 Node / Electron 依赖：主进程、preload、渲染层与 smoke 脚本共同消费。

export const GIT_AGENT_ID = 'ag_git'
export function isGitAgent(agent: { id: string }): boolean {
  return agent.id === GIT_AGENT_ID
}
/** Git UI 统一错误码（主进程全部 fail-closed 返回，绝不抛未处理 reject） */
export type GitUiErrorCode =
  | 'bad-request'
  | 'dir-not-allowed'
  | 'not-a-repo'
  | 'readonly-managed'
  | 'locked-by-task'
  | 'stale-ref'
  | 'conflict'
  | 'dirty-worktree'
  | 'auth-required'
  | 'no-git-identity'
  | 'amend-blocked'
  | 'cancelled'
  | 'timeout'
  | 'git-failed'
  | 'ai-failed'
  | 'not-found'
  | 'unsupported'
export type GitUiResult<T> =
  | { ok: true; data: T; outputId?: string }
  | {
    ok: false
    code: GitUiErrorCode
    error: string
    outputId?: string
    conflictFiles?: string[]
    conflictKind?: GitConflictKind
    /** 待写入内容里仍有冲突标记（标记已解决、提交、继续时返回），用户确认后可带 allowConflictMarkers 重试 */
    markerFiles?: GitConflictMarker[]
    /** 变基当前提交已无改动，需用户确认后带 skipEmpty 重试 */
    emptyStep?: { sha: string; subject: string }
    /** 硬重置会覆盖的未跟踪文件，需用户确认后带 allowOverwriteUntracked 重试 */
    overwriteFiles?: string[]
    /** 与 overwriteFiles 一同返回的清单标识；重试时原样回传，主进程复扫后清单已变则再次返回清单要求重新确认 */
    overwriteToken?: string
    authRequired?: boolean
    authHost?: string
    authHint?: GitAuthFailureHint
    authProviderHint?: GitCredentialProvider
    cancelled?: boolean
    backupPath?: string
    /** 写操作在执行期间被超时或取消强杀中断（可能遗留 .git/index.lock 或半写入文件） */
    interruptedWrite?: boolean
    /** 锁重试期间检测到陈旧 .git/index.lock 并提前结束退避 */
    staleLockDetected?: boolean
    /** 拉取/检出被未跟踪或已跟踪文件覆盖的细粒度分类 */
    overwriteKind?: 'untracked' | 'tracked'
    /** 拉取被未跟踪文件覆盖时的只读中断残留诊断摘要 */
    interruptedPullDiagnosis?: GitInterruptedPullDiagnosis
    /** 网络同步超时或连接失败时的内网代理冲突只读诊断 */
    proxyDiagnosis?: GitProxyDiagnosis
    /** 同步被拒的结构化原因：remote-ahead=远端有本地没有的提交（non-fast-forward / fetch first）；lease-rejected=带保护强推的租约失效 */
    syncReason?: 'remote-ahead' | 'lease-rejected'
    /** 自动贮藏恢复失败时保留的贮藏条目，供界面引导手动恢复 */
    pendingStash?: { sha: string; ref: string }
    /** 撤销被拒（code='stale-ref'）：当前值与日志记录的操作后值不符的引用，整体拒绝、不恢复任何引用 */
    undoConflicts?: GitOpUndoConflict[]
  }
