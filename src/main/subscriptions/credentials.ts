// 本地 CLI 与 CLIProxyAPI 凭证文件解析及本机凭证目录只读发现。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SubscriptionProvider, SubscriptionSource } from '../../shared/subscriptions'
import type { DiscoveredAccount, StoredAccount } from './types'
import { PROVIDER_DEFAULT_LABELS } from './constants'
import { digest, isRecord, str, parseTimestampMs, decodeJwtPayload, stableId } from './utils'
import { normalizeClaudePlan } from './quota-parsers'

// ============================================================
// 凭证文件解析（Claude Code / Codex / CLIProxyAPI auth-dir）
// ============================================================

function inferProviderFromHint(raw: Record<string, unknown>, filePath?: string): SubscriptionProvider | null {
  const typeVal = str(raw.type ?? raw.provider)?.toLowerCase()
  if (typeVal) {
    if (typeVal.includes('claude') || typeVal.includes('anthropic')) return 'claude'
    if (typeVal.includes('codex') || typeVal.includes('openai') || typeVal.includes('chatgpt')) return 'codex'
    if (typeVal.includes('antigravity')) return 'antigravity'
    if (typeVal.includes('kimi') || typeVal.includes('moonshot')) return 'kimi'
  }
  if (isRecord(raw.claudeAiOauth)) return 'claude'
  if (isRecord(raw.tokens) && (raw.tokens.access_token || raw.tokens.id_token)) return 'codex'
  if (raw.chatgpt_account_id || raw.chatgptAccountId) return 'codex'
  if (filePath) {
    const base = path.basename(filePath).toLowerCase()
    if (base.startsWith('claude') || base.includes('anthropic')) return 'claude'
    if (base.startsWith('codex') || base.includes('chatgpt')) return 'codex'
    if (base.startsWith('antigravity')) return 'antigravity'
    if (base.startsWith('kimi')) return 'kimi'
  }
  return null
}

export function parseAuthJsonContent(
  rawText: string,
  hintProvider?: SubscriptionProvider,
  sourcePath?: string,
  source: SubscriptionSource = 'local-cli',
  now = Date.now()
): StoredAccount | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  // 1. Claude Code ~/.claude/.credentials.json 嵌套结构
  if (isRecord(parsed.claudeAiOauth)) {
    const oauth = parsed.claudeAiOauth
    const accessToken = str(oauth.accessToken ?? oauth.access_token)
    if (!accessToken) return null
    const refreshToken = str(oauth.refreshToken ?? oauth.refresh_token)
    const expiresAt = parseTimestampMs(oauth.expiresAt ?? oauth.expires_at)
    const plan = normalizeClaudePlan(str(oauth.subscriptionType ?? oauth.rateLimitTier))
    const seed = sourcePath ? `local:${sourcePath}` : `claude:${accessToken.slice(0, 16)}`
    return {
      id: stableId(seed),
      provider: 'claude',
      source,
      ...(sourcePath ? { sourcePath } : {}),
      label: 'Claude Code',
      ...(plan ? { plan } : {}),
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      status: expiresAt && expiresAt < now && !refreshToken ? 'expired' : 'idle'
    }
  }

  // 2. Codex CLI ~/.codex/auth.json 嵌套结构
  if (isRecord(parsed.tokens)) {
    const tokens = parsed.tokens
    const accessToken = str(tokens.access_token ?? tokens.accessToken)
    if (!accessToken) return null
    const refreshToken = str(tokens.refresh_token ?? tokens.refreshToken)
    const expiresAt = parseTimestampMs(tokens.expires_at ?? tokens.expiresAt)
    const idPayload = decodeJwtPayload(tokens.id_token)
    const authClaim = isRecord(idPayload?.['https://api.openai.com/auth']) ? idPayload['https://api.openai.com/auth'] : null
    const email = str(idPayload?.email)
    const accountId = str(tokens.account_id ?? authClaim?.chatgpt_account_id ?? idPayload?.chatgpt_account_id)
    const plan = str(authClaim?.chatgpt_plan_type ?? idPayload?.chatgpt_plan_type)
    const seed = sourcePath ? `local:${sourcePath}` : `codex:${accountId ?? email ?? accessToken.slice(0, 16)}`
    return {
      id: stableId(seed),
      provider: 'codex',
      source,
      ...(sourcePath ? { sourcePath } : {}),
      label: email ? `Codex (${email})` : 'ChatGPT / Codex',
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(accountId ? { accountId } : {}),
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      status: expiresAt && expiresAt < now && !refreshToken ? 'expired' : 'idle'
    }
  }

  // 3. 扁平结构（CLIProxyAPI ~/.cli-proxy-api/*.json 等）
  const provider = hintProvider ?? inferProviderFromHint(parsed, sourcePath)
  if (!provider) return null
  const tokenObj = isRecord(parsed.token) ? parsed.token : null
  const accessToken = str(parsed.access_token ?? parsed.accessToken ?? tokenObj?.access_token ?? parsed.api_key ?? parsed.token)
  if (!accessToken) return null
  const refreshToken = str(parsed.refresh_token ?? parsed.refreshToken ?? tokenObj?.refresh_token)
  const idPayload = decodeJwtPayload(parsed.id_token ?? tokenObj?.id_token)
  const authClaim = isRecord(idPayload?.['https://api.openai.com/auth']) ? idPayload['https://api.openai.com/auth'] : null
  const email = str(parsed.email ?? idPayload?.email)
  const accountId = str(parsed.chatgpt_account_id ?? parsed.chatgptAccountId ?? parsed.account_id ?? authClaim?.chatgpt_account_id)
  const plan = str(parsed.plan_type ?? parsed.planType ?? authClaim?.chatgpt_plan_type)
  const expiresAt = parseTimestampMs(parsed.expired ?? parsed.expires_at ?? parsed.expiresAt ?? tokenObj?.expiry)
  const projectId = str(parsed.project_id ?? parsed.projectId)
  const seed = sourcePath ? `local:${sourcePath}` : `${provider}:${email ?? accountId ?? accessToken.slice(0, 16)}`
  const baseLabel = PROVIDER_DEFAULT_LABELS[provider]
  return {
    id: stableId(seed),
    provider,
    source,
    ...(sourcePath ? { sourcePath } : {}),
    label: email ? `${baseLabel} (${email})` : (sourcePath ? `${baseLabel} · ${path.basename(sourcePath, '.json')}` : baseLabel),
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(accountId ? { accountId } : {}),
    ...(projectId ? { projectId } : {}),
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    status: expiresAt && expiresAt < now && !refreshToken ? 'expired' : 'idle'
  }
}

function fileRevision(stat: fs.Stats): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.birthtimeMs}`
}

export function discoverLocalCredentials(homedir = os.homedir(), now = Date.now()): DiscoveredAccount[] {
  const discovered: DiscoveredAccount[] = []
  const seenIds = new Set<string>()
  const read = (filePath: string, provider: SubscriptionProvider | undefined, source: SubscriptionSource) => {
    try {
      const before = fs.statSync(filePath, { throwIfNoEntry: false })
      if (!before?.isFile()) return
      const raw = fs.readFileSync(filePath, 'utf8')
      const revision = fileRevision(before)
      if (revision !== fileRevision(fs.statSync(filePath))) return
      const account = parseAuthJsonContent(raw, provider, filePath, source, now)
      if (!account || seenIds.has(account.id)) return
      seenIds.add(account.id)
      // 重写原路径也结束旧代际，即使在两次发现中间切回了相同内容。
      discovered.push({ ...account, fingerprint: digest(JSON.stringify([account.provider, source, revision, raw])) })
    } catch { /* 外部凭据可能正在被替换，下一轮重新发现 */ }
  }

  const claudeCredPath = path.join(homedir, '.claude', '.credentials.json')
  read(claudeCredPath, 'claude', 'local-cli')

  const codexAuthPath = path.join(homedir, '.codex', 'auth.json')
  read(codexAuthPath, 'codex', 'local-cli')

  const cpaDir = path.join(homedir, '.cli-proxy-api')
  try {
    if (fs.existsSync(cpaDir)) {
      const entries = fs.readdirSync(cpaDir).filter((name) => name.endsWith('.json')).sort().slice(0, 64)
      for (const name of entries) {
        const full = path.join(cpaDir, name)
        read(full, undefined, 'cliproxy')
      }
    }
  } catch { /* 外部目录不可读时静默跳过 */ }

  return discovered
}
