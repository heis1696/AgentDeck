// Git 工作台错误横幅纯文案映射：胶囊标题、警示色调与处置建议（零 React 运行时依赖）。
import { describeGitUiError, type GitAuthFailureHint, type GitUiErrorCode } from '../../../../shared/git-ui'
import type { GitFailure } from './controls'

const INTERRUPTED_WRITE_HINT =
  '本次中断发生在写入工作区或 .git/index 阶段，可能遗留 .git/index.lock 锁文件或半写入文件，建议先刷新并核对工作区状态后再重试。'
const STALE_LOCK_HINT =
  '检测到陈旧锁文件 .git/index.lock 导致重试提前终止；请确认无外部 Git 进程后，点击刷新并在上方锁告警横幅中核实「清除死锁」。'
const TIMEOUT_HINT =
  '操作超时：请检查网络连接、VPN/代理配置或远端服务状态后重试；大仓拉取已下载的 Git 对象会保存在本地，重新拉取无需从头下载。'

export function authBannerHint(authHint?: GitAuthFailureHint): string {
  switch (authHint) {
    case 'two-factor-required':
      return '远端已开启双重验证（2FA）或禁用密码登录 — 请点击「凭据登录」，使用「访问令牌 (PAT)」或「浏览器 / 系统登录」'
    case 'gcm-oauth-unconfigured':
      return '企业自建服务器未配置系统 GCM OAuth 应用 — 请点击「凭据登录」，改用「访问令牌 (PAT)」登录并加密保存'
    case 'token-scope':
      return '访问令牌已过期或权限不足 — 请点击「凭据登录」重新生成令牌（GitLab 需勾选 read_repository 与 write_repository）'
    case 'gcm-unavailable':
      return '本机未检测到可用系统凭据管理器（GCM） — 请点击「凭据登录」，使用「访问令牌 (PAT)」完成认证'
    case 'interactive-cancelled':
      return '上次浏览器 / 系统登录已取消 — 可点击「凭据登录」重新发起或改用「访问令牌 (PAT)」'
    default:
      return '凭据缺失或已失效 — 可点击「凭据登录」，使用「访问令牌 (PAT)」、「浏览器 / 系统登录」或账号密码完成认证'
  }
}

export function gitErrorTitle(
  code: GitUiErrorCode,
  operation: string,
  failure?: { interruptedWrite?: boolean; staleLockDetected?: boolean }
): string {
  if (failure?.interruptedWrite) return `${operation}写入中断`
  if (failure?.staleLockDetected) return `${operation}遇死锁`
  if (code === 'timeout') return `${operation}超时`
  if (code === 'conflict') return `${operation}产生冲突`
  if (code === 'git-failed') return `${operation}失败`
  return `${operation} · ${describeGitUiError(code).title}`
}

export function isWarnGitError(
  code: GitUiErrorCode,
  failure?: { interruptedWrite?: boolean; staleLockDetected?: boolean }
): boolean {
  return Boolean(
    failure?.interruptedWrite ||
    failure?.staleLockDetected ||
    code === 'stale-ref' ||
    code === 'dirty-worktree' ||
    code === 'conflict' ||
    code === 'locked-by-task' ||
    code === 'auth-required' ||
    code === 'no-git-identity' ||
    code === 'amend-blocked'
  )
}

export function gitErrorHint(failure: GitFailure): string | undefined {
  if (failure.interruptedWrite) return INTERRUPTED_WRITE_HINT
  if (failure.staleLockDetected) return STALE_LOCK_HINT
  if (failure.proxyDiagnosis) return failure.proxyDiagnosis.summary
  if (failure.code === 'timeout') return TIMEOUT_HINT
  if (failure.interruptedPullDiagnosis) return failure.interruptedPullDiagnosis.summary
  if (failure.code === 'auth-required') return authBannerHint(failure.authHint)
  if (failure.code === 'git-failed' || failure.code === 'cancelled') return undefined
  return describeGitUiError(failure.code).hint
}
