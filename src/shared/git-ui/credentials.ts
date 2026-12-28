// 凭据识别工具：主机规范化、提供方识别、PAT 用户名与建链 URL、鉴权失败分类。

import type { GitCredentialProvider, GitAuthFailureHint } from './types-sync'

/** 将 HTTP(S) Git 远端地址规范化为 protocol://host[:port]（剥离内嵌凭据、路径与查询串；非法地址返回 null） */
export function normalizeGitCredentialHost(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    const defaultPort = parsed.protocol === 'https:' ? '443' : '80'
    const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}`
  } catch {
    return null
  }
}
/** 按主机名或远端报错特征识别 Git 托管平台（兼容 gitlab.com 与企业自建 GitLab 等） */
export function detectGitCredentialProvider(hostOrUrl: string, errorText = ''): GitCredentialProvider {
  const normalized = normalizeGitCredentialHost(hostOrUrl)
  if (normalized) {
    try {
      const host = new URL(normalized).hostname.toLowerCase()
      if (host === 'gitlab.com' || host.endsWith('.gitlab.com') || host.includes('gitlab')) return 'gitlab'
      if (host === 'github.com' || host.endsWith('.github.com') || host.includes('github')) return 'github'
      if (host === 'gitee.com' || host.endsWith('.gitee.com')) return 'gitee'
      if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org') || host.includes('bitbucket')) return 'bitbucket'
      if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) return 'azure'
      if (host.includes('gitea') || host.includes('forgejo') || host.includes('gogs')) return 'gitea'
    } catch {}
  }
  if (errorText) {
    if (/aka\.ms\/gcm\/gitlab|http basic:\s*access denied|\bread_repository\b|\bwrite_repository\b|\bgitlab\b/i.test(errorText)) return 'gitlab'
    if (/\bgithub\b|x-access-token|support for password authentication was removed/i.test(errorText)) return 'github'
    if (/\bgitea\b|\bforgejo\b/i.test(errorText)) return 'gitea'
    if (/\bgitee\b/i.test(errorText)) return 'gitee'
    if (/\bbitbucket\b|app password/i.test(errorText)) return 'bitbucket'
    if (/\bazure\b|dev\.azure\.com/i.test(errorText)) return 'azure'
  }
  return 'generic'
}
/** 各平台使用个人访问令牌 (PAT) 时的推荐默认 HTTP Basic 用户名（空字符串表示平台要求填写账号/邮箱） */
export function defaultGitPatUsername(provider: GitCredentialProvider): string {
  switch (provider) {
    case 'gitlab': return 'oauth2'
    case 'github': return 'x-access-token'
    case 'gitea': return 'token'
    case 'azure': return 'azure'
    case 'gitee':
    case 'bitbucket': return ''
    default: return 'oauth2'
  }
}
/** 构造各平台创建个人访问令牌 (PAT) 的浏览器直达地址（严格校验 http(s) origin，非法返回 null） */
export function buildGitPatCreateUrl(origin: string, provider: GitCredentialProvider): string | null {
  const normalized = normalizeGitCredentialHost(origin)
  if (!normalized) return null
  switch (provider) {
    case 'gitlab':
      return `${normalized}/-/user_settings/personal_access_tokens?name=AgentDeck&scopes=read_repository,write_repository`
    case 'github':
      return `${normalized}/settings/tokens/new?description=AgentDeck&scopes=repo`
    case 'gitea':
      return `${normalized}/user/settings/applications`
    case 'gitee':
      return `${normalized}/profile/personal_access_tokens/new`
    case 'bitbucket':
      return `${normalized}/account/settings/app-passwords/`
    case 'azure':
      return `${normalized}/_usersSettings/tokens`
    default:
      return null
  }
}
/** 轻量判断输入秘钥是否具备常见个人访问令牌前缀（绝不泄露明文，仅用于自动归类 mode='pat'） */
export function looksLikeGitPat(secret: string): boolean {
  if (typeof secret !== 'string') return false
  const trimmed = secret.trim()
  return /^(?:glpat-|gloas-|gldt-|glrt-|ghp_|github_pat_|gho_|ghu_|ghs_|ATBB)/i.test(trimmed)
}
/** 从 Git / GCM 脱敏输出中判定是否属于认证失败，并提取 2FA / PAT / GCM 细粒度诊断提示 */
export function classifyGitAuthFailure(text: string): {
  authRequired: boolean
  hint?: GitAuthFailureHint
  providerHint?: GitCredentialProvider
} {
  if (!text) return { authRequired: false }
  const provider = detectGitCredentialProvider('', text)
  const providerHint = provider !== 'generic' ? provider : undefined

  if (/missing oauth configuration|oauth[^\r\n]*not configured|aka\.ms\/gcm\/gitlab/i.test(text)) {
    return { authRequired: true, hint: 'gcm-oauth-unconfigured', providerHint: providerHint ?? 'gitlab' }
  }
  if (/user cancell?ed|cancell?ed by user|dialog[^\r\n]*cancell?ed|authentication[^\r\n]*cancell?ed/i.test(text)) {
    return { authRequired: true, hint: 'interactive-cancelled', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /\b(?:2fa|two[- ]factor|multi[- ]factor|mfa|second[- ]factor)\b|must use a personal access token|required to use a token instead of a password|password authentication (?:was removed|is not supported|has been disabled)|token instead of a password|app password|http basic:\s*access denied[^\r\n]*(?:token|password|2fa|two[- ]factor)|\b(?:saml|sso)\b[^\r\n]*(?:enforc|authoriz|token|sign[- ]in|login|auth)/i.test(text)
  ) {
    return { authRequired: true, hint: 'two-factor-required', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /improperly scoped|insufficient scope|token[^\r\n]*(?:expired|revoked)|(?:expired|revoked)[^\r\n]*token|\b(?:read_repository|write_repository)\b/i.test(text)
  ) {
    return { authRequired: true, hint: 'token-scope', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /cannot prompt because user interactivity has been disabled|interactive authentication is disabled|credential[- ]manager[^\r\n]*(?:not found|not a git command)|not a git command[^\r\n]*credential[- ]manager/i.test(text)
  ) {
    return { authRequired: true, hint: 'gcm-unavailable', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /authentication failed|authorization failed|access denied|permission denied \(publickey|could not read (?:username|password)|terminal prompts? disabled|(?:http|status|error|returned error)[^\r\n]*\b(?:401|403)\b|invalid (?:username|password|credentials|token)|repository not found.*authentication|logon failed|http basic:\s*access denied/i.test(text)
  ) {
    return { authRequired: true, hint: 'invalid-credentials', ...(providerHint ? { providerHint } : {}) }
  }
  return { authRequired: false }
}
