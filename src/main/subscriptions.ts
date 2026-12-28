// 订阅与 OAuth 凭证监控（CLIProxyAPI 同源契约）：零外部 npm 依赖。
// 职责：
// 1. 本地 CLI / CLIProxyAPI 凭证只读发现（~/.claude/.credentials.json, ~/.codex/auth.json, ~/.cli-proxy-api/*.json）；
// 2. OAuth PKCE 登录（Claude 授权码流 / Codex localhost:1455 回调 + 手动回退）与 token 刷新；
// 3. 实时配额解析与拉取（Claude / Codex / Antigravity / Kimi / GLM）+ DeepSeek 余额 + API 预设延迟/模型/余额探测；
// 4. 所有 token 均按可选 safeStorage 加密落盘，对外投影严格脱敏（SubscriptionAccountView 不含凭证原文）。
// 门面模块：仅转出口订阅监控核心类、配额解析与本地凭证发现接口，实现位于 ./subscriptions/。

export type { SubscriptionManagerOptions } from './subscriptions/types'
export { decodeJwtPayload } from './subscriptions/utils'
export { parseClaudeQuota } from './subscriptions/quota-parsers'
export { parseCodexQuota } from './subscriptions/quota-parsers'
export { parseAntigravityQuota } from './subscriptions/quota-parsers'
export { parseGlmQuota } from './subscriptions/quota-parsers'
export { parseKimiQuota } from './subscriptions/quota-parsers'
export { parseDeepSeekBalance } from './subscriptions/quota-parsers'
export { parseAuthJsonContent } from './subscriptions/credentials'
export { discoverLocalCredentials } from './subscriptions/credentials'
export { SubscriptionManager } from './subscriptions/manager'
