// 各订阅服务商 OAuth、配额端点常量与默认显示标签（含 Antigravity 内置客户端凭据）。

import type { SubscriptionProvider } from '../../shared/subscriptions'

export const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'

export const CLAUDE_AUTH_URL = 'https://claude.ai/oauth/authorize'

export const CLAUDE_REDIRECT_URI = 'https://console.anthropic.com/oauth/code/callback'

export const CLAUDE_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token'

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

export const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

export const CODEX_AUTH_URL = 'https://auth.openai.com/oauth/authorize'

export const CODEX_REDIRECT_PORT = 1455

export const CODEX_REDIRECT_URI = `http://localhost:${CODEX_REDIRECT_PORT}/auth/callback`

export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'

export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

// Antigravity 登录用的是 Google Antigravity 产品自带的 OAuth「安装型应用」客户端（client id + client secret）。
// 这不是任何用户的私钥，本项目也无法轮换它：同一对值内嵌在官方 agy.exe / language_server.exe 里，
// 第三方工具普遍照此复用。安装型流程靠 PKCE 保护，client secret 本身不承担保密职责
// （https://developers.google.com/identity/protocols/oauth2#installed）；它无法在运行时从本机安装里稳定提取
// （值与相邻字符串粘连）。GitHub 推送保护会按密钥形态拦截这段字面量，需要仓库所有者在推送时放行。
export const GOOGLE_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'

export const GOOGLE_CLIENT_SECRET = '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'

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

export const ANTIGRAVITY_PORT = 51121

export const ANTIGRAVITY_QUOTA_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'
]

export const ANTIGRAVITY_LOAD_CODE_ASSIST_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'

export const KIMI_USAGE_URLS = [
  'https://api.kimi.com/coding/v1/usages',
  'https://api.kimi.ai/coding/v1/usages'
]

// DeepSeek 开放平台余额：GET /user/balance，Bearer API Key（无 OAuth）。
// 响应 { is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }，
// 金额均为字符串。契约见 https://api-docs.deepseek.com/api/get-user-balance
export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'

export const DEEPSEEK_BALANCE_HOST = /^https?:\/\/api\.deepseek\.com(?:[:/]|$)/i

export const PROVIDER_DEFAULT_LABELS: Record<SubscriptionProvider, string> = {
  claude: 'Claude Code',
  codex: 'ChatGPT / Codex',
  antigravity: 'Antigravity',
  kimi: 'Kimi Code',
  glm: 'GLM · 智谱 BigModel',
  deepseek: 'DeepSeek API'
}

export const VALID_PROVIDERS = new Set<SubscriptionProvider>(['claude', 'codex', 'antigravity', 'kimi', 'glm', 'deepseek'])
