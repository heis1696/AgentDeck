// 同步与凭据的接口类型：pull 模式、凭据提供方/形态、fetch all、忽略/显示与凭据库读写。

import type { GitUiErrorCode } from './core'
import type { GitConflictKind, GitRepoSummaryItem } from './types-status'

export type GitPullMode = 'ff-only' | 'merge' | 'manual-merge' | 'rebase'
/** 凭据认证方式：pat = 个人访问令牌（2FA 推荐）；password = 账号密码；system = 交给系统凭据管理器 (GCM / 浏览器 2FA/OAuth) 托管 */
export type GitCredentialMode = 'pat' | 'password' | 'system'
/** 远端 Git 托管平台提示（用于 PAT 快捷创建链接、默认用户名补全与系统 GCM provider 提示） */
export type GitCredentialProvider = 'gitlab' | 'github' | 'gitea' | 'gitee' | 'bitbucket' | 'azure' | 'generic'
/** 认证失败细粒度诊断原因（主进程结构化识别，供前端直出 2FA / PAT / GCM 引导） */
export type GitAuthFailureHint =
  | 'two-factor-required'
  | 'token-scope'
  | 'gcm-oauth-unconfigured'
  | 'gcm-unavailable'
  | 'interactive-cancelled'
  | 'invalid-credentials'
export interface GitSyncEphemeralCredential {
  username: string
  secret: string
  mode?: 'pat' | 'password'
  provider?: GitCredentialProvider
}
export interface GitSyncInput {
  previewPush?: boolean
  pushToken?: string
  dir: string
  op: 'fetch' | 'pull' | 'push'
  pullMode?: GitPullMode
  setUpstream?: boolean
  opId?: string
  expectedHeadSha?: string
  expectedBranch?: string
  /** 允许弹出 OS Git Credential Manager / 浏览器 OAuth (2FA) 登录窗 */
  allowInteractiveAuth?: boolean
  /** 配合 allowInteractiveAuth=true：先清除系统 GCM 中该 host 的旧缓存，强制重新交互登录（切换账号/2FA 过期） */
  resetSystemCredential?: boolean
  /** 配合 allowInteractiveAuth=true：可选平台提示（如企业自建 GitLab 传 'gitlab' 唤醒 GCM GitLab 协议） */
  authProviderHint?: GitCredentialProvider
  /** 仅本次同步使用的凭据（绝不进日志；配合 saveCredentialOnSuccess=true 时仅认证成功后才加密落盘） */
  ephemeralCredential?: GitSyncEphemeralCredential
  /** 为 true 时：仅本次同步认证真正成功后才把 ephemeralCredential 加密写入密码库（失败不污染密码库） */
  saveCredentialOnSuccess?: boolean
  /** 仅 op='push'：改写过历史的分支用 --force-with-lease 覆盖远端。租约取本次预检（pushToken）绑定的远端提交，远端已被他人推进时拒绝 */
  forceWithLease?: boolean
  /** 仅 op='fetch'：同时清理远端已删除的跟踪分支（--prune）；不会删除任何本地分支或标签 */
  prune?: boolean
}
export interface GitSyncData {
  mergePending?: boolean
  canAutoPull?: boolean
  pushToken?: string
  pushTargetKey?: string
  pushWorkerKey?: string
  op: 'fetch' | 'pull' | 'push'
  summary: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
  /** 本次同步认证成功后是否顺带把凭据加密写入了密码库 */
  credentialSaved?: boolean
  /** 本次交互式系统登录成功后是否已将该服务器切换为系统凭据管理器托管 */
  systemCredentialAdopted?: boolean
  /** 本次推送使用了带保护的强制覆盖 */
  forceWithLease?: boolean
  /** 本次获取清理掉的远端跟踪分支名（不含 refs/remotes/ 前缀） */
  pruned?: string[]
}
export interface GitFetchAllInput {
  dirs: string[]
  /** 并发上限（默认 3，范围 1..5） */
  concurrency?: number
  opId?: string
  /** 同时清理各仓库远端已删除的跟踪分支（--prune） */
  prune?: boolean
}
export interface GitFetchAllItemResult {
  repoDir: string
  name: string
  ok: boolean
  code?: GitUiErrorCode
  summary?: string
  error?: string
  authRequired?: boolean
  authHost?: string
  cancelled?: boolean
  durationMs: number
  repo?: GitRepoSummaryItem
  /** 该仓库本次清理掉的远端跟踪分支名 */
  pruned?: string[]
}
export interface GitFetchAllData {
  total: number
  succeeded: number
  failed: number
  cancelled: number
  results: GitFetchAllItemResult[]
}
export interface GitFetchAllProgressEvent {
  opId: string
  repoDir: string
  name: string
  phase: 'started' | 'done'
  completed: number
  total: number
  result?: GitFetchAllItemResult
}
export interface GitIgnoreInput {
  dir: string
  patterns: string[]
}
export interface GitIgnoreData {
  added: string[]
  skipped: string[]
}
export interface GitRevealFileInput {
  dir: string
  file: string
  /** false（默认）在资源管理器中定位；true 用系统默认应用打开该文件（拦截可执行脚本/程序） */
  open?: boolean
}
export interface GitRevealFileData {
  path: string
}
export interface GitCredentialEntry {
  id: string
  /** 规范化后的远端 Origin（protocol://host[:port]，不含账号密码与仓库路径） */
  host: string
  /** mode='system' 时可为空字符串或展示探测到的系统登录账号 */
  username: string
  /** 凭据类型（兼容旧记录缺省视为 'password'） */
  mode?: GitCredentialMode
  /** 可选平台提示（如企业自建 GitLab 记住为 'gitlab'） */
  provider?: GitCredentialProvider
  updatedAt: number
}
export interface GitCredentialListData {
  entries: GitCredentialEntry[]
  encryptionAvailable: boolean
  /** 探测本机 Git 是否配置了系统凭据管理器（credential.helper） */
  systemHelperAvailable?: boolean
  systemHelperName?: string
}
export interface GitCredentialSaveInput {
  /** 支持输入 Origin 或完整 http(s) 仓库地址，主进程统一规范化为 protocol://host[:port] */
  host: string
  /** mode='pat' 时可留空按平台自动补全（如 GitLab -> oauth2）；mode='system' 时可选 */
  username?: string
  /** mode='system' 时不传；mode='pat'|'password' 时必填 */
  secret?: string
  mode?: GitCredentialMode
  provider?: GitCredentialProvider
}
export interface GitCredentialDeleteInput {
  id: string
}
export interface GitCredentialSystemLoginInput {
  /** 支持 Origin 或完整 http(s) 仓库 URL */
  host: string
  /** 可选当前仓库目录：若仓库远端与 host 匹配，用只读 ls-remote 联调验证并由 Git 自动落盘到系统 GCM */
  dir?: string
  /** 可选平台提示（如企业自建 GitLab 传 'gitlab'） */
  provider?: GitCredentialProvider
  /** 是否先执行 git credential reject 清除系统旧缓存后再触发全新 2FA/OAuth 交互登录 */
  resetExisting?: boolean
  opId?: string
}
export interface GitCredentialSystemLoginData {
  entry: GitCredentialEntry
  verified: boolean
  summary: string
}
