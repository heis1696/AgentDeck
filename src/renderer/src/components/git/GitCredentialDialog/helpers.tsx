// Git 凭据对话框共用常量、认证诊断提示、PAT 指引文案与外部链接辅助函数。

import type { ReactNode } from 'react'
import { defaultGitPatUsername, type GitAuthFailureHint, type GitCredentialEntry, type GitCredentialMode, type GitCredentialProvider, type GitSyncInput } from '../../../../../shared/git-ui'
import { bridge } from '../../../api'

export const OP_LABELS: Record<GitSyncInput['op'], string> = {
  fetch: '获取',
  pull: '拉取',
  push: '推送'
}

export const PROVIDER_OPTIONS: ReadonlyArray<{ value: GitCredentialProvider; label: string; shortLabel: string }> = [
  { value: 'gitlab', label: 'GitLab（含自建）', shortLabel: 'GitLab' },
  { value: 'github', label: 'GitHub', shortLabel: 'GitHub' },
  { value: 'gitea', label: 'Gitea / Forgejo', shortLabel: 'Gitea / Forgejo' },
  { value: 'gitee', label: 'Gitee', shortLabel: 'Gitee' },
  { value: 'bitbucket', label: 'Bitbucket', shortLabel: 'Bitbucket' },
  { value: 'azure', label: 'Azure DevOps', shortLabel: 'Azure DevOps' },
  { value: 'generic', label: '其他通用 Git', shortLabel: '通用 Git' }
]

interface DiagnosticBanner {
  tone: 'warn' | 'info'
  title: string
  detail: string
}

export function getDiagnosticBanner(authHint?: GitAuthFailureHint): DiagnosticBanner | null {
  switch (authHint) {
    case 'two-factor-required':
      return {
        tone: 'warn',
        title: '检测到远端已开启双重验证（2FA）或禁用密码登录',
        detail: '请使用「访问令牌 (PAT)」或「浏览器 / 系统登录」，不要填写账号登录密码（若已填写令牌，请确认未过期且权限完整）。'
      }
    case 'gcm-oauth-unconfigured':
      return {
        tone: 'warn',
        title: '该企业自建服务器未配置系统 GCM OAuth 应用',
        detail: '已切换至「访问令牌 (PAT)」，点击下方按钮前往平台生成令牌并加密保存即可（完整支持 2FA）。'
      }
    case 'token-scope':
      return {
        tone: 'warn',
        title: '访问令牌已过期或权限不足',
        detail: '请重新生成令牌（GitLab 需勾选 read_repository 与 write_repository）。'
      }
    case 'gcm-unavailable':
      return {
        tone: 'warn',
        title: '本机未检测到可用系统凭据管理器（GCM）',
        detail: '请使用「访问令牌 (PAT)」完成登录。'
      }
    case 'interactive-cancelled':
      return {
        tone: 'info',
        title: '上次浏览器 / 系统登录已取消',
        detail: '可重新发起浏览器 / 系统登录，或改用访问令牌 (PAT)。'
      }
    default:
      return null
  }
}

export function pickDefaultLoginTab(
  authHint: GitAuthFailureHint | undefined,
  matchedMode: GitCredentialMode | undefined,
  provider: GitCredentialProvider
): GitCredentialMode {
  if (
    authHint === 'gcm-oauth-unconfigured'
    || authHint === 'gcm-unavailable'
    || authHint === 'token-scope'
    || authHint === 'two-factor-required'
  ) {
    return 'pat'
  }
  if (matchedMode === 'system') return 'system'
  if (matchedMode === 'pat' || provider === 'gitlab' || provider === 'github') return 'pat'
  if (matchedMode === 'password') return 'password'
  return 'pat'
}

export function openExternalUrl(url: string, onOpenExternal?: (url: string) => void) {
  if (onOpenExternal) {
    onOpenExternal(url)
    return
  }
  const hostBridge = (typeof window !== 'undefined'
    ? (window as unknown as { agentdeck?: { openPath?: (target: string) => unknown } }).agentdeck
    : undefined)
  const openFn = bridge?.openPath ?? hostBridge?.openPath
  if (typeof openFn === 'function') {
    Promise.resolve(openFn(url)).catch(() => {})
    return
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

export function renderPatGuideCopy(provider: GitCredentialProvider): ReactNode {
  switch (provider) {
    case 'gitlab':
      return <><strong>GitLab 2FA 推荐做法：</strong>创建 Personal Access Token 并勾选 <code>read_repository</code>、<code>write_repository</code>（旧版自建 GitLab 可在头像 → Preferences → Access Tokens 创建；用户名留空默认 <code>oauth2</code>）。</>
    case 'github':
      return <><strong>GitHub 2FA 推荐做法：</strong>创建 Fine-grained 或 Classic PAT 并勾选 <code>repo</code> 权限（用户名留空自动填 <code>x-access-token</code>）。</>
    case 'gitea':
      return <><strong>Gitea / Forgejo 2FA：</strong>在应用设置中生成访问令牌并勾选仓库读写权限（用户名留空默认 <code>token</code>）。</>
    case 'gitee':
      return <><strong>Gitee 2FA：</strong>生成私人令牌并勾选 <code>projects</code> 权限，用户名请填写你的 Gitee 账号或邮箱。</>
    case 'bitbucket':
      return <><strong>Bitbucket 2FA：</strong>请创建 App Password 并填写你的 Bitbucket 用户名。</>
    case 'azure':
      return <><strong>Azure DevOps：</strong>请生成 Code (Read &amp; write) 权限的 PAT（用户名留空默认 <code>azure</code>）。</>
    default:
      return <>请前往你的 Git 服务器个人设置中生成 Personal Access Token（个人访问令牌），用户名留空默认 <code>oauth2</code>。</>
  }
}

export function formatEntrySubtitle(entry: GitCredentialEntry): string {
  const providerMeta = entry.provider && entry.provider !== 'generic'
    ? PROVIDER_OPTIONS.find(option => option.value === entry.provider)
    : undefined
  const prefix = providerMeta ? `平台：${providerMeta.shortLabel} · ` : ''
  if (entry.mode === 'pat') {
    const account = entry.username || defaultGitPatUsername(entry.provider ?? 'generic') || 'oauth2'
    return `${prefix}账号：${account} · 访问令牌已加密保存`
  }
  if (entry.mode === 'system') {
    return `${prefix}${entry.username ? `账号：${entry.username} · ` : ''}由系统 GCM / 浏览器 2FA 托管（不覆盖系统凭据）`
  }
  return `${prefix}账号：${entry.username} · 密码已加密保存`
}
