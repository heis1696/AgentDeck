import type { SubscriptionQuota } from '../../shared/subscriptions'
import type { StoredAccount } from './types'
import { CLAUDE_USAGE_URL, CLAUDE_PROFILE_URL, CODEX_USAGE_URL, ANTIGRAVITY_QUOTA_URLS, ANTIGRAVITY_LOAD_CODE_ASSIST_URL, KIMI_USAGE_URLS, DEEPSEEK_BALANCE_URL } from './constants'
import { parseClaudeQuota, parseCodexQuota, parseAntigravityQuota, parseGlmQuota, parseKimiQuota, parseDeepSeekBalance } from './quota-parsers'
import { EmptyQuotaError, QuotaRateLimit } from './quota-http'
import { readNativeCodexQuota } from './codex-native'
import { quotaQuality } from './quota-observation'
import { isRecord, str, quotaHttpError } from './utils'

interface QuotaReaderOptions {
  observedAt: number
  request: (label: string, url: string, options: RequestInit) => Promise<Response>
  refreshToken: () => Promise<boolean>
}

export async function fetchProviderQuota(account: StoredAccount, options: QuotaReaderOptions): Promise<SubscriptionQuota> {
  const { observedAt: now, request, refreshToken } = options
  if (account.provider === 'claude') {
    const headers = {
      Authorization: `Bearer ${account.accessToken}`,
      'Content-Type': 'application/json',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-cli/2.1.280 (external, cli)'
    }
    const res = await request('Claude', CLAUDE_USAGE_URL, { headers, signal: AbortSignal.timeout(15_000) })
    if (res.status === 401 && await refreshToken()) return fetchProviderQuota(account, options)
    if (!res.ok) throw new Error(quotaHttpError(res.status, 'Claude'))
    const usageJson = await res.json()
    let profileJson: unknown
    if (!account.email || !account.plan) {
      try {
        const profile = await request('Claude', CLAUDE_PROFILE_URL, { headers, signal: AbortSignal.timeout(8000) })
        if (profile.ok) profileJson = await profile.json()
      } catch (error) {
        if (error instanceof QuotaRateLimit) throw error
      }
    }
    return parseClaudeQuota(usageJson, profileJson, now)
  }

  if (account.provider === 'codex') {
    const native = await readNativeCodexQuota(account, now)
    if (native) return native
    const headers: Record<string, string> = {
      Authorization: `Bearer ${account.accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) (codex-tui/0.149.1)'
    }
    if (account.accountId) headers['ChatGPT-Account-Id'] = account.accountId
    const readHttp = () => {
      headers.Authorization = `Bearer ${account.accessToken}`
      return request('Codex', CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(15_000) })
    }
    let res = await readHttp()
    if (res.status === 401 && await refreshToken()) res = await readHttp()
    if (!res.ok) throw new Error(quotaHttpError(res.status, 'Codex'))
    return parseCodexQuota(await res.json(), now)
  }

  if (account.provider === 'antigravity') {
    const headers = {
      Authorization: `Bearer ${account.accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'antigravity/hub/2.23.0 darwin/arm64'
    }
    let tierRaw: unknown
    try {
      const tier = await request('Antigravity', ANTIGRAVITY_LOAD_CODE_ASSIST_URL, {
        method: 'POST', headers, body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
        signal: AbortSignal.timeout(10_000)
      })
      if (tier.ok) tierRaw = await tier.json()
    } catch (error) {
      if (error instanceof QuotaRateLimit) throw error
    }
    if (isRecord(tierRaw)) {
      const project = tierRaw.cloudaicompanionProject
      account.projectId = str(project) ?? (isRecord(project) ? str(project.id) : undefined) ?? account.projectId
    }
    return readFallbackEndpoints('Antigravity', ANTIGRAVITY_QUOTA_URLS, options,
      { method: 'POST', headers, body: JSON.stringify(account.projectId ? { project: account.projectId } : {}) },
      (body) => parseAntigravityQuota(body, tierRaw, now), () => fetchProviderQuota(account, options))
  }

  if (account.provider === 'glm') {
    const base = account.region === 'intl' ? 'https://api.z.ai' : 'https://open.bigmodel.cn'
    // GLM 的 Authorization 使用裸 Key。
    const res = await request('GLM', `${base}/api/monitor/usage/quota/limit`, {
      headers: { Authorization: account.accessToken, 'Accept-Language': 'en-US,en', 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (res.status === 401 || res.status === 403) throw new Error('GLM API Key 无效或没有 Coding Plan 权限')
    if (!res.ok) throw new Error(quotaHttpError(res.status, 'GLM'))
    const raw: unknown = await res.json()
    if (isRecord(raw) && raw.success === false) {
      const reason = str(raw.msg)
      throw new Error(`GLM API Key 无效或没有 Coding Plan 权限${reason ? `：${reason}` : ''}`)
    }
    if (!isRecord(raw) || !isRecord(raw.data) || !Array.isArray(raw.data.limits)) {
      throw new EmptyQuotaError('GLM 配额响应无效，请检查 Coding Plan 权限')
    }
    const quota = parseGlmQuota(raw, now)
    if (quota.plan?.includes(account.accessToken)) delete quota.plan
    return quota
  }

  if (account.provider === 'deepseek') {
    const res = await request('DeepSeek', DEEPSEEK_BALANCE_URL, {
      headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (res.status === 401 || res.status === 403) throw new Error('DeepSeek API Key 无效或已失效')
    if (!res.ok) throw new Error(quotaHttpError(res.status, 'DeepSeek'))
    const raw: unknown = await res.json().catch(() => null)
    if (!isRecord(raw) || !Array.isArray(raw.balance_infos)) throw new EmptyQuotaError('DeepSeek 余额响应无效')
    return parseDeepSeekBalance(raw, now)
  }

  return readFallbackEndpoints('Kimi', KIMI_USAGE_URLS, options,
    { headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' } },
    (body) => parseKimiQuota(body, now))
}

async function readFallbackEndpoints(
  label: string, urls: readonly string[], options: QuotaReaderOptions, init: RequestInit,
  parse: (body: unknown) => SubscriptionQuota, retry?: () => Promise<SubscriptionQuota>
): Promise<SubscriptionQuota> {
  let lastError: unknown = new Error(`${label} 配额接口无响应`)
  let empty: SubscriptionQuota | undefined
  for (const url of urls) {
    let res: Response
    try {
      res = await options.request(label, url, { ...init, signal: AbortSignal.timeout(12_000) })
      if (res.ok) {
        const quota = parse(await res.json())
        if (quotaQuality(quota) !== 'empty') return quota
        if (!empty || quota.windows.length > empty.windows.length) empty = quota
        continue
      }
    } catch (error) {
      if (error instanceof QuotaRateLimit) throw error
      lastError = error
      continue
    }
    if (res.status === 401 && retry && await options.refreshToken()) return retry()
    lastError = new Error(quotaHttpError(res.status, label))
    if (res.status === 401 || res.status === 403) throw lastError
  }
  if (empty) return empty
  throw lastError
}
