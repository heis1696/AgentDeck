import { CLAUDE_CLIENT_ID, CLAUDE_TOKEN_URL, CODEX_CLIENT_ID, CODEX_TOKEN_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_TOKEN_URL } from './constants'
import { QuotaRateLimit, requestQuotaEndpoint } from './quota-http'
import type { StoredAccount } from './types'
import { digest, isRecord, num, str } from './utils'

interface RotatedCredentials {
  accessToken: string
  refreshToken: string
  expiresAt?: number
}

interface RefreshGrant {
  knownAccess: Set<string>
  latest?: RotatedCredentials
  pending?: Promise<RotatedCredentials | undefined>
  limit?: QuotaRateLimit
}

function grantKey(account: StoredAccount): string | undefined {
  return account.refreshToken ? `${account.provider}:${digest(account.refreshToken)}` : undefined
}

// 同一 refresh token 可能同时来自托管导入与外部文件。轮换后旧摘要仍路由到最新凭据。
export class OAuthRefreshes {
  private readonly grants = new Map<string, RefreshGrant>()

  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly now: () => number,
    private readonly prepareSave: (matches: (candidate: StoredAccount) => boolean) => (credentials: RotatedCredentials) => void
  ) {}

  private grantFor(account: StoredAccount): RefreshGrant | undefined {
    const key = grantKey(account)
    return key ? this.grants.get(key) : undefined
  }

  latestFor(account: StoredAccount): RotatedCredentials | undefined {
    const grant = this.grantFor(account)
    // 外部文件写入的新 access token 先按新代际采集。只有参与过轮换的旧引用直接采用缓存结果。
    return grant?.knownAccess.has(digest(account.accessToken)) ? grant.latest : undefined
  }

  async refresh(account: StoredAccount): Promise<RotatedCredentials | undefined> {
    const key = grantKey(account)
    if (!key || !account.refreshToken) return
    const grant: RefreshGrant = this.grants.get(key) ?? { knownAccess: new Set() }
    grant.knownAccess.add(digest(account.accessToken))
    if (grant.pending) return grant.pending
    if (grant.latest && (grant.latest.accessToken !== account.accessToken || grant.latest.refreshToken !== account.refreshToken)) {
      return grant.latest
    }
    if (grant.limit && grant.limit.cooldown.retryAt > this.now()) throw grant.limit

    this.grants.set(key, grant)
    const save = this.prepareSave(candidate => this.grantFor(candidate) === grant)
    grant.pending = this.exchange(account.provider, account.refreshToken).then(credentials => {
      if (credentials) {
        grant.latest = credentials
        this.grants.set(`${account.provider}:${digest(credentials.refreshToken)}`, grant)
        save(credentials)
      }
      return credentials
    }).catch(error => {
      if (error instanceof QuotaRateLimit) grant.limit = error
      throw error
    }).finally(() => { delete grant.pending })
    return grant.pending
  }

  private async exchange(provider: StoredAccount['provider'], refreshToken: string): Promise<RotatedCredentials | undefined> {
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') return
    const claude = provider === 'claude'
    const google = provider === 'antigravity'
    const url = claude ? CLAUDE_TOKEN_URL : google ? GOOGLE_TOKEN_URL : CODEX_TOKEN_URL
    const params = {
      grant_type: 'refresh_token', refresh_token: refreshToken,
      client_id: claude ? CLAUDE_CLIENT_ID : google ? GOOGLE_CLIENT_ID : CODEX_CLIENT_ID,
      ...(google ? { client_secret: GOOGLE_CLIENT_SECRET } : {})
    }
    let response: Response
    try {
      response = await requestQuotaEndpoint(this.fetchFn, this.now, `${provider} OAuth`, url, {
        method: 'POST', headers: { 'Content-Type': claude ? 'application/json' : 'application/x-www-form-urlencoded' },
        body: claude ? JSON.stringify(params) : new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(15_000)
      })
    } catch (error) {
      if (error instanceof QuotaRateLimit) throw error
      // 传输异常可能回显请求表单。交由配额端点按原有鉴权逻辑报告错误。
      return
    }
    if (!response.ok) return
    const body: unknown = await response.json().catch(() => null)
    if (!isRecord(body)) return
    const accessToken = str(body.access_token)
    if (!accessToken) return
    const expiresIn = num(body.expires_in)
    return { accessToken, refreshToken: str(body.refresh_token) ?? refreshToken, expiresAt: expiresIn ? this.now() + expiresIn * 1000 : undefined }
  }
}
