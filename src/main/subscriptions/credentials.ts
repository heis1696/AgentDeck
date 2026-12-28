// 本地 CLI 与 CLIProxyAPI 凭证文件解析及本机凭证目录只读发现。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SubscriptionProvider, SubscriptionSource } from '../../shared/subscriptions'
import type { StoredAccount } from './types'
import { PROVIDER_DEFAULT_LABELS } from './constants'
import { isRecord, str, parseTimestampMs, decodeJwtPayload, stableId } from './utils'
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
  source: SubscriptionSource = 'local-cli'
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
      status: expiresAt && expiresAt < Date.now() && !refreshToken ? 'expired' : 'idle'
    }
  }

  // 2. Codex CLI ~/.codex/auth.json 嵌套结构
  if (isRecord(parsed.tokens)) {
    const tokens = parsed.tokens
    const accessToken = str(tokens.access_token ?? tokens.accessToken)
    if (!accessToken) return null
    const refreshToken = str(tokens.refresh_token ?? tokens.refreshToken)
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
      status: 'idle'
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
    status: expiresAt && expiresAt < Date.now() && !refreshToken ? 'expired' : 'idle'
  }
}

export function discoverLocalCredentials(homedir = os.homedir()): StoredAccount[] {
  const discovered: StoredAccount[] = []
  const seenIds = new Set<string>()
  const push = (acc: StoredAccount | null) => {
    if (!acc || seenIds.has(acc.id)) return
    seenIds.add(acc.id)
    discovered.push(acc)
  }

  const readSafe = (filePath: string): string | null => {
    try {
      if (!fs.existsSync(filePath)) return null
      return fs.readFileSync(filePath, 'utf8')
    } catch {
      return null
    }
  }

  const claudeCredPath = path.join(homedir, '.claude', '.credentials.json')
  const claudeRaw = readSafe(claudeCredPath)
  if (claudeRaw) push(parseAuthJsonContent(claudeRaw, 'claude', claudeCredPath, 'local-cli'))

  const codexAuthPath = path.join(homedir, '.codex', 'auth.json')
  const codexRaw = readSafe(codexAuthPath)
  if (codexRaw) push(parseAuthJsonContent(codexRaw, 'codex', codexAuthPath, 'local-cli'))

  const cpaDir = path.join(homedir, '.cli-proxy-api')
  try {
    if (fs.existsSync(cpaDir)) {
      const entries = fs.readdirSync(cpaDir).filter((name) => name.endsWith('.json')).sort().slice(0, 64)
      for (const name of entries) {
        const full = path.join(cpaDir, name)
        const raw = readSafe(full)
        if (raw) push(parseAuthJsonContent(raw, undefined, full, 'cliproxy'))
      }
    }
  } catch { /* 外部目录不可读时静默跳过 */ }

  return discovered
}
