// SubscriptionManager 核心类：负责凭据持久化、OAuth PKCE 登录、配额刷新、三档预警与预设探测。

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { ApiPreset } from '../presets'
import { systemFetch } from '../net-fetch'
import { DEFAULT_QUOTA_THRESHOLD, QUOTA_ALERT_LEVELS, cloneDefaultQuotaAlertTiers, isValidQuotaAlertTiers, isValidQuotaThreshold, normalizeQuotaAlertTiers, quotaWindowCrossedAlertLevels, quotaWindowRemainingPercent } from '../../shared/subscriptions'
import type { QuotaAlert, QuotaAlertLevel, QuotaAlertTiers } from '../../shared/subscriptions'
import type { OAuthStartResult, OAuthStatusResult, PresetProbeResult, SubscriptionAccountView, SubscriptionProvider, SubscriptionQuota } from '../../shared/subscriptions'
import type { StoredAccount, PersistedState, OAuthSession, SubscriptionManagerOptions } from './types'
import { CLAUDE_CLIENT_ID, CLAUDE_AUTH_URL, CLAUDE_REDIRECT_URI, CLAUDE_TOKEN_URL, CLAUDE_USAGE_URL, CLAUDE_PROFILE_URL, CODEX_CLIENT_ID, CODEX_AUTH_URL, CODEX_REDIRECT_PORT, CODEX_REDIRECT_URI, CODEX_TOKEN_URL, CODEX_USAGE_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_TOKEN_URL, ANTIGRAVITY_PORT, ANTIGRAVITY_QUOTA_URLS, ANTIGRAVITY_LOAD_CODE_ASSIST_URL, KIMI_USAGE_URLS, DEEPSEEK_BALANCE_URL, DEEPSEEK_BALANCE_HOST, PROVIDER_DEFAULT_LABELS, VALID_PROVIDERS } from './constants'
import { isRecord, str, num, isAlertLevel, sanitizeAlertedTiers, decodeJwtPayload, stableId, escapeHtml, toPublicView, quotaHttpError } from './utils'
import { parseClaudeQuota, parseCodexQuota, parseAntigravityQuota, parseGlmQuota, parseKimiQuota, parseDeepSeekBalance } from './quota-parsers'
import { parseAuthJsonContent, discoverLocalCredentials } from './credentials'

export class SubscriptionManager {
  private readonly storeFile: string
  private readonly homedir: string
  private readonly openExternal?: (url: string) => void | Promise<void>
  private readonly encrypt: (plain: string) => string
  private readonly decrypt: (cipher: string) => string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private state: PersistedState
  private observer?: (alerts: QuotaAlert[]) => void
  private readonly sessions = new Map<string, OAuthSession>()

  constructor(options: SubscriptionManagerOptions) {
    this.storeFile = path.join(options.storageDir, 'subscription-accounts.json')
    this.homedir = options.homedir ?? os.homedir()
    this.openExternal = options.openExternal
    this.encrypt = options.encrypt ?? ((plain) => plain)
    this.decrypt = options.decrypt ?? ((cipher) => cipher)
    this.fetchFn = options.fetchFn ?? systemFetch
    this.now = options.now ?? (() => Date.now())
    this.state = this.loadState()
  }

  private loadState(): PersistedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.storeFile, 'utf8')) as Partial<PersistedState>
      const accounts = Array.isArray(raw.accounts)
        ? raw.accounts
            .filter((item): item is StoredAccount => isRecord(item) && typeof item.id === 'string' && VALID_PROVIDERS.has(item.provider as SubscriptionProvider))
            .map((item) => ({
              ...item,
              accessToken: this.decrypt(item.accessToken),
              ...(item.refreshToken ? { refreshToken: this.decrypt(item.refreshToken) } : {})
            }))
        : []
      const dismissedExternalIds = Array.isArray(raw.dismissedExternalIds) ? raw.dismissedExternalIds.filter((x): x is string => typeof x === 'string') : []
      const externalSnapshots = isRecord(raw.externalSnapshots) ? (raw.externalSnapshots as PersistedState['externalSnapshots']) : {}
      return {
        accounts,
        dismissedExternalIds,
        externalSnapshots,
        quotaThreshold: isValidQuotaThreshold(raw.quotaThreshold) ? raw.quotaThreshold : DEFAULT_QUOTA_THRESHOLD,
        alertedWindows: isRecord(raw.alertedWindows) ? raw.alertedWindows as Record<string, string[]> : {},
        alertTiers: normalizeQuotaAlertTiers(raw.alertTiers),
        alertedTiers: sanitizeAlertedTiers(raw.alertedTiers)
      }
    } catch {
      return { accounts: [], dismissedExternalIds: [], externalSnapshots: {}, quotaThreshold: DEFAULT_QUOTA_THRESHOLD, alertedWindows: {}, alertTiers: cloneDefaultQuotaAlertTiers(), alertedTiers: {} }
    }
  }

  private saveState(): void {
    fs.mkdirSync(path.dirname(this.storeFile), { recursive: true })
    const encrypted: PersistedState = {
      accounts: this.state.accounts.map((acc) => ({
        ...acc,
        accessToken: this.encrypt(acc.accessToken),
        ...(acc.refreshToken ? { refreshToken: this.encrypt(acc.refreshToken) } : {})
      })),
      quotaThreshold: this.state.quotaThreshold,
      alertedWindows: this.state.alertedWindows,
      alertTiers: this.state.alertTiers,
      alertedTiers: this.state.alertedTiers,
      dismissedExternalIds: this.state.dismissedExternalIds,
      externalSnapshots: this.state.externalSnapshots
    }
    fs.writeFileSync(this.storeFile, JSON.stringify(encrypted, null, 2), { mode: 0o600 })
  }

  getQuotaThreshold(): number { return this.state.quotaThreshold }

  setQuotaThreshold(value: number): number {
    if (!isValidQuotaThreshold(value)) throw new Error('危险线必须是 50–100 的整数')
    this.state.quotaThreshold = value
    this.saveState()
    this.observer?.([])
    return value
  }

  getAlertTiers(): QuotaAlertTiers {
    return {
      tier1: { ...this.state.alertTiers.tier1 },
      tier2: { ...this.state.alertTiers.tier2 },
      tier3: { ...this.state.alertTiers.tier3 }
    }
  }

  setAlertTiers(tiers: QuotaAlertTiers): QuotaAlertTiers {
    if (!isValidQuotaAlertTiers(tiers)) throw new Error('预警档位必须为 1–99 的严格递减整数（第一档 > 第二档 > 第三档）')
    this.state.alertTiers = normalizeQuotaAlertTiers(tiers)
    // re-arm：遍历当前已知账号快照，把剩余量已高于新阈值的档位记录释放（不立即触发旧快照报警）
    const quotaById = new Map<string, SubscriptionQuota | undefined>()
    for (const acc of this.state.accounts) quotaById.set(acc.id, acc.quota)
    for (const [id, snap] of Object.entries(this.state.externalSnapshots)) {
      if (!quotaById.has(id)) quotaById.set(id, snap.quota)
    }
    for (const [accountId, windows] of Object.entries(this.state.alertedTiers)) {
      const quota = quotaById.get(accountId)
      if (!quota) continue
      const nextWindows: Record<string, QuotaAlertLevel[]> = {}
      for (const [windowId, levels] of Object.entries(windows)) {
        const window = quota.windows.find((item) => item.id === windowId)
        const rem = window ? quotaWindowRemainingPercent(window) : null
        if (rem === null) { nextWindows[windowId] = levels; continue } // 无剩余量口径 / 窗口消失：保留原记账
        const kept = levels.filter((lv) => rem <= this.state.alertTiers[lv].remainingPercent)
        if (kept.length > 0) nextWindows[windowId] = kept
      }
      if (Object.keys(nextWindows).length > 0) this.state.alertedTiers[accountId] = nextWindows
      else delete this.state.alertedTiers[accountId]
    }
    this.saveState()
    this.observer?.([])
    return this.getAlertTiers()
  }

  setObserver(observer: (alerts: QuotaAlert[]) => void): void { this.observer = observer }

  private mergedAccounts(): StoredAccount[] {
    const dismissed = new Set(this.state.dismissedExternalIds)
    const managedIds = new Set(this.state.accounts.map((a) => a.id))
    const external = discoverLocalCredentials(this.homedir)
      .filter((acc) => !dismissed.has(acc.id) && !managedIds.has(acc.id) && !this.state.accounts.some((managed) =>
        managed.provider === 'antigravity' && acc.provider === managed.provider && !!managed.email && managed.email.toLowerCase() === acc.email?.toLowerCase()))
      .map((acc) => {
        const snap = this.state.externalSnapshots[acc.id]
        if (!snap) return acc
        return {
          ...acc,
          ...(snap.lastCheckedAt ? { lastCheckedAt: snap.lastCheckedAt } : {}),
          ...(snap.quota ? { quota: snap.quota } : {}),
          ...(snap.error ? { error: snap.error } : {}),
          ...(snap.status ? { status: snap.status } : {}),
          ...(snap.quota?.plan ? { plan: snap.quota.plan } : {}),
          ...(snap.quota?.email ? { email: snap.quota.email } : {})
        }
      })
    return [...this.state.accounts, ...external]
  }

  list(): SubscriptionAccountView[] {
    return this.mergedAccounts().map(toPublicView)
  }

  scanLocal(): { accounts: SubscriptionAccountView[]; discoveredCount: number } {
    this.state.dismissedExternalIds = []
    this.saveState()
    const externalCount = discoverLocalCredentials(this.homedir).length
    return { accounts: this.list(), discoveredCount: externalCount }
  }

  importFromText(rawText: string, filePath?: string): { ok: boolean; account?: SubscriptionAccountView; error?: string } {
    const parsed = parseAuthJsonContent(rawText, undefined, filePath, 'manual')
    if (!parsed) return { ok: false, error: '无法识别该凭证文件格式（需要 Claude / Codex / Antigravity / Kimi JSON）' }
    // 导入文件后拥有独立持久化 id（不依赖外部路径消失）
    const imported: StoredAccount = { ...parsed, id: stableId(`import:${parsed.provider}:${parsed.email ?? parsed.accountId ?? parsed.accessToken.slice(0, 16)}`), source: 'manual' }
    delete imported.sourcePath
    this.upsertManagedAccount(imported)
    return { ok: true, account: toPublicView(imported) }
  }

  addManualToken(input: { provider: SubscriptionProvider; label: string; token: string; accountId?: string; region?: 'cn' | 'intl' }): { ok: boolean; account?: SubscriptionAccountView; error?: string } {
    if (!VALID_PROVIDERS.has(input.provider)) return { ok: false, error: '不支持的服务商类型' }
    const token = input.token.trim()
    if (!token) return { ok: false, error: 'Token 不能为空' }
    const label = input.label.trim() || PROVIDER_DEFAULT_LABELS[input.provider]
    const account: StoredAccount = {
      id: stableId(input.provider === 'glm' ? `manual:glm:${input.region ?? 'cn'}:${token}` : `manual:${input.provider}:${token.slice(0, 20)}`),
      provider: input.provider,
      source: 'manual',
      ...(input.provider === 'glm' ? { region: input.region === 'intl' ? 'intl' as const : 'cn' as const } : {}),
      label: label.includes(token) ? PROVIDER_DEFAULT_LABELS[input.provider] : label,
      ...(input.provider !== 'glm' && input.accountId?.trim() ? { accountId: input.accountId.trim() } : {}),
      accessToken: token,
      status: 'idle'
    }
    this.upsertManagedAccount(account)
    return { ok: true, account: toPublicView(account) }
  }

  remove(accountId: string): { ok: boolean; error?: string } {
    const existingIdx = this.state.accounts.findIndex((a) => a.id === accountId)
    if (existingIdx >= 0) {
      this.state.accounts.splice(existingIdx, 1)
      delete this.state.alertedTiers[accountId] // 移除账号同步清掉预警去重记账（同 ID 重新添加后能正常触发）
      this.saveState()
      return { ok: true }
    }
    if (!this.state.dismissedExternalIds.includes(accountId)) {
      this.state.dismissedExternalIds.push(accountId)
      delete this.state.externalSnapshots[accountId]
      delete this.state.alertedTiers[accountId] // 隐藏外部账号同理清理
      this.saveState()
    }
    return { ok: true }
  }

  private upsertManagedAccount(account: StoredAccount): void {
    const idx = this.state.accounts.findIndex((item) => item.id === account.id ||
      (account.provider === 'antigravity' && item.provider === account.provider && !!account.email && item.email?.toLowerCase() === account.email.toLowerCase()))
    if (idx >= 0) {
      account.id = this.state.accounts[idx].id
      if (!account.refreshToken) account.refreshToken = this.state.accounts[idx].refreshToken
      this.state.accounts[idx] = { ...this.state.accounts[idx], ...account }
    }
    else this.state.accounts.push(account)
    this.saveState()
    this.observer?.([])
  }

  private persistAccountResult(account: StoredAccount): void {
    const idx = this.state.accounts.findIndex((item) => item.id === account.id)
    if (idx >= 0) {
      this.state.accounts[idx] = account
    } else {
      this.state.externalSnapshots[account.id] = {
        lastCheckedAt: account.lastCheckedAt,
        quota: account.quota,
        error: account.error,
        status: account.status
      }
    }
    this.saveState()
  }

  // ---- OAuth PKCE ----

  private pruneSessions(): void {
    if (this.sessions.size <= 10) return
    const cutoff = this.now() - 5 * 60_000
    for (const [id, session] of this.sessions) {
      if (session.status !== 'pending' && (session.finishedAt ?? 0) <= cutoff) {
        this.sessions.delete(id)
      }
    }
    if (this.sessions.size > 30) {
      for (const [id, session] of this.sessions) {
        if (session.status !== 'pending') {
          this.sessions.delete(id)
          if (this.sessions.size <= 20) break
        }
      }
    }
  }

  async startOAuth(provider: 'claude' | 'codex' | 'antigravity'): Promise<OAuthStartResult> {
    this.pruneSessions()
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') {
      return { ok: false, error: `暂不支持 ${provider} 一键 OAuth，请使用文件或 Token 导入` }
    }
    const sessionId = crypto.randomUUID()
    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const state = crypto.randomBytes(24).toString('base64url')

    if (provider === 'claude') {
      const params = new URLSearchParams({
        code: 'true',
        client_id: CLAUDE_CLIENT_ID,
        response_type: 'code',
        redirect_uri: CLAUDE_REDIRECT_URI,
        scope: 'org:create_api_key user:profile user:inference',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state
      })
      const authUrl = `${CLAUDE_AUTH_URL}?${params.toString()}`
      const session: OAuthSession = {
        id: sessionId,
        provider: 'claude',
        mode: 'manual-code',
        verifier,
        state,
        redirectUri: CLAUDE_REDIRECT_URI,
        status: 'pending'
      }
      this.sessions.set(sessionId, session)
      session.timer = setTimeout(() => {
        if (session.status === 'pending') {
          session.status = 'failed'
          session.finishedAt = this.now()
          session.error = 'OAuth 登录会话已超时'
        }
      }, 10 * 60_000)
      session.timer.unref?.()
      await this.openExternal?.(authUrl)
      return { ok: true, sessionId, provider, authUrl, mode: 'manual-code' }
    }

    const isGoogle = provider === 'antigravity'
    const port = isGoogle ? ANTIGRAVITY_PORT : CODEX_REDIRECT_PORT
    const redirectUri = isGoogle ? `http://localhost:${port}/oauth-callback` : CODEX_REDIRECT_URI
    const params = new URLSearchParams(isGoogle ? {
      response_type: 'code', client_id: GOOGLE_CLIENT_ID, redirect_uri: redirectUri,
      scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/aicode https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs',
      code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent'
    } : {
      response_type: 'code', client_id: CODEX_CLIENT_ID, redirect_uri: redirectUri,
      scope: 'openid profile email offline_access', code_challenge: challenge,
      code_challenge_method: 'S256', id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', state
    })
    const authUrl = `${isGoogle ? 'https://accounts.google.com/o/oauth2/v2/auth' : CODEX_AUTH_URL}?${params.toString()}`
    const session: OAuthSession = { id: sessionId, provider, mode: 'loopback', verifier, state, redirectUri, status: 'pending' }
    this.sessions.set(sessionId, session)

    const bound = await new Promise<boolean>((resolve) => {
      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
        if (reqUrl.pathname !== (isGoogle ? '/oauth-callback' : '/auth/callback')) {
          res.writeHead(404, { Connection: 'close' }).end('Not Found')
          return
        }
        const errParam = reqUrl.searchParams.get('error_description') || reqUrl.searchParams.get('error')
        const code = reqUrl.searchParams.get('code')
        const cbState = reqUrl.searchParams.get('state')
        if (cbState !== session.state) {
          res.writeHead(400, { Connection: 'close' }).end('Invalid state')
          return
        }
        if (errParam) {
          if (!session.exchangePromise && session.status === 'pending') {
            session.status = 'failed'
            session.finishedAt = this.now()
            session.error = '授权失败，请重新发起 OAuth 登录'
          }
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
          res.end('<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>授权失败</h2><p>可以关闭此页面并返回 AgentDeck 查看详情。</p></body></html>')
          if (!session.exchangePromise) this.cleanupSessionTransport(session)
          return
        }
        if (!code || cbState !== session.state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
          res.end('<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>授权参数无效</h2></body></html>')
          return
        }
        // 等后端换取凭证落地后再响应回调页：避免换 token 失败/超时时浏览器提前报「授权成功」误导用户关闭弹窗
        void (async () => {
          const result = await this.completeSessionExchange(session, code, cbState, { deferServerClose: true })
          const finalize = () => this.cleanupSessionTransport(session)
          if (res.writableEnded || res.destroyed) {
            finalize()
            return
          }
          if (result.ok) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
            res.end('<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>授权成功</h2><p>已将凭证同步回 AgentDeck，您可以安全关闭此浏览器页面。</p></body></html>', finalize)
          } else {
            const detail = escapeHtml(result.error || '换取凭证失败，请返回 AgentDeck 查看详情。')
            res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
            res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>授权未完成</h2><p>${detail}</p><p>请返回 AgentDeck 检查网络或系统代理设置后重试。</p></body></html>`, finalize)
          }
        })()
      })
      server.once('error', () => {
        session.mode = 'manual-code'
        resolve(false)
      })
      server.listen(port, '127.0.0.1', () => {
        session.server = server
        resolve(true)
      })
    })

    if (!bound) session.mode = 'manual-code'
    session.timer = setTimeout(() => {
      if (session.status === 'pending') {
        session.status = 'failed'
        session.finishedAt = this.now()
        session.error = 'OAuth 等待回调超时'
        this.cleanupSessionTransport(session)
      }
    }, 5 * 60_000)
    session.timer.unref?.()
    await this.openExternal?.(authUrl)
    return { ok: true, sessionId, provider, authUrl, mode: session.mode }
  }

  oauthStatus(sessionId: string): OAuthStatusResult {
    this.pruneSessions()
    const session = this.sessions.get(sessionId)
    if (!session) return { status: 'not_found', error: 'OAuth 会话不存在' }
    return {
      status: session.status,
      ...(session.account ? { account: session.account } : {}),
      ...(session.error ? { error: session.error } : {})
    }
  }

  async submitOAuthCallback(sessionId: string, callbackOrCode: string): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status !== 'pending') return { ok: false, error: 'OAuth 会话已失效，请重新发起' }
    const trimmed = callbackOrCode.trim()
    if (!trimmed) return { ok: false, error: '请粘贴授权码或回调链接' }

    let code = trimmed
    let parsedState = session.state
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed)
        const c = u.searchParams.get('code')
        if (!c) return { ok: false, error: '回调链接中未找到 code 参数' }
        code = c
        parsedState = u.searchParams.get('state') ?? (session.provider === 'claude' ? session.state : '')
      } catch {
        return { ok: false, error: '回调链接格式无效' }
      }
    } else if (trimmed.includes('#')) {
      const [c, st] = trimmed.split('#', 2)
      code = c.trim()
      if (st?.trim()) parsedState = st.trim()
    }
    if (session.provider !== 'claude' && parsedState !== session.state) {
      return { ok: false, error: 'state 校验失败，请重新发起 OAuth 登录' }
    }
    return this.completeSessionExchange(session, code, parsedState)
  }

  cancelOAuth(sessionId: string): { ok: boolean } {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: true }
    if (session.status === 'pending') {
      session.status = 'cancelled'
      session.finishedAt = this.now()
    }
    this.cleanupSessionTransport(session)
    return { ok: true }
  }

  private clearSessionTimer(session: OAuthSession): void {
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = undefined
    }
  }

  private cleanupSessionTransport(session: OAuthSession): void {
    this.clearSessionTimer(session)
    if (session.server) {
      try { session.server.close() } catch {}
      session.server = undefined
    }
  }

  private async completeSessionExchange(
    session: OAuthSession,
    code: string,
    state: string,
    opts?: { deferServerClose?: boolean }
  ): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> {
    if (session.exchangePromise) return session.exchangePromise
    if (session.status !== 'pending') {
      return { ok: false, error: session.error ?? 'OAuth 会话已失效，请重新发起' }
    }
    if (opts?.deferServerClose) this.clearSessionTimer(session)
    else this.cleanupSessionTransport(session)

    const run = async (): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> => {
      try {
        const account = session.provider === 'claude'
          ? await this.exchangeClaudeCode(code, state, session.verifier, session.redirectUri)
          : session.provider === 'antigravity' ? await this.exchangeAntigravityCode(code, session.verifier, session.redirectUri)
            : await this.exchangeCodexCode(code, session.verifier, session.redirectUri)
        if (session.status === 'cancelled') {
          return { ok: false, error: 'OAuth 登录已取消' }
        }
        this.upsertManagedAccount(account)
        await this.refreshOne(account)
        const view = toPublicView(account)
        session.status = 'completed'
        session.finishedAt = this.now()
        session.account = view
        return { ok: true, account: view }
      } catch (err) {
        if (session.status === 'cancelled') {
          return { ok: false, error: 'OAuth 登录已取消' }
        }
        let msg = err instanceof Error ? err.message : String(err)
        for (const secret of [code, session.verifier, state]) {
          if (secret) msg = msg.split(secret).join('[已隐藏]')
        }
        session.status = 'failed'
        session.finishedAt = this.now()
        session.error = msg
        return { ok: false, error: msg }
      }
    }
    session.exchangePromise = run()
    return session.exchangePromise
  }

  private async exchangeClaudeCode(code: string, state: string, verifier: string, redirectUri: string): Promise<StoredAccount> {
    const res = await this.fetchFn(CLAUDE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        state,
        client_id: CLAUDE_CLIENT_ID,
        redirect_uri: redirectUri,
        code_verifier: verifier
      }),
      signal: AbortSignal.timeout(20_000)
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || !str(body.access_token)) {
      throw new Error(str(body.error_description ?? body.error) ?? `Claude OAuth 换取 Token 失败 (HTTP ${res.status})`)
    }
    const accessToken = str(body.access_token)!
    const refreshToken = str(body.refresh_token)
    const expiresIn = num(body.expires_in)
    const accountObj = isRecord(body.account) ? body.account : null
    const email = str(accountObj?.email_address ?? body.email)
    return {
      id: stableId(`oauth:claude:${email ?? accessToken.slice(0, 16)}`),
      provider: 'claude',
      source: 'oauth',
      label: email ? `Claude (${email})` : 'Claude Code',
      ...(email ? { email } : {}),
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresIn ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      status: 'idle'
    }
  }

  private async exchangeAntigravityCode(code: string, verifier: string, redirectUri: string): Promise<StoredAccount> {
    const res = await this.fetchFn(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri }).toString(), signal: AbortSignal.timeout(20_000) })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    const accessToken = str(body.access_token)
    if (!res.ok || !accessToken) {
      const reason = str(body.error_description ?? body.error)
      throw new Error(reason ? `Antigravity OAuth 换取凭证失败：${reason} (HTTP ${res.status})` : `Antigravity OAuth 换取凭证失败 (HTTP ${res.status})`)
    }
    const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
    const profile = await this.fetchFn('https://www.googleapis.com/oauth2/v2/userinfo?alt=json', { headers, signal: AbortSignal.timeout(10_000) })
    if (!profile.ok) throw new Error(`获取 Google 用户信息失败 (HTTP ${profile.status})`)
    const user = await profile.json() as Record<string, unknown>
    const email = str(user.email)
    if (!email) throw new Error('Google 用户信息缺少邮箱')
    const tierRes = await this.fetchFn(ANTIGRAVITY_LOAD_CODE_ASSIST_URL, { method: 'POST', headers, body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }), signal: AbortSignal.timeout(10_000) })
    const tier: unknown = tierRes.ok ? await tierRes.json() : {}
    const project = isRecord(tier) ? tier.cloudaicompanionProject : undefined
    const projectId = str(project) ?? (isRecord(project) ? str(project.id) : undefined)
    const plan = parseAntigravityQuota({}, tier, this.now()).plan
    const refreshToken = str(body.refresh_token), expiresIn = num(body.expires_in)
    return { id: stableId(`oauth:antigravity:${email.toLowerCase()}`), provider: 'antigravity', source: 'oauth', label: `Antigravity (${email})`, email, accessToken, ...(projectId ? { projectId } : {}), ...(plan ? { plan } : {}), ...(refreshToken ? { refreshToken } : {}), ...(expiresIn ? { expiresAt: this.now() + expiresIn * 1000 } : {}), status: 'idle' }
  }

  private async exchangeCodexCode(code: string, verifier: string, redirectUri: string): Promise<StoredAccount> {
    const bodyParams = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri
    })
    const res = await this.fetchFn(CODEX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams.toString(),
      signal: AbortSignal.timeout(20_000)
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || !str(body.access_token)) {
      throw new Error(str(body.error_description ?? body.error) ?? `Codex OAuth 换取 Token 失败 (HTTP ${res.status})`)
    }
    const accessToken = str(body.access_token)!
    const refreshToken = str(body.refresh_token)
    const expiresIn = num(body.expires_in)
    const idPayload = decodeJwtPayload(body.id_token)
    const authClaim = isRecord(idPayload?.['https://api.openai.com/auth']) ? idPayload['https://api.openai.com/auth'] : null
    const email = str(idPayload?.email)
    const accountId = str(authClaim?.chatgpt_account_id ?? idPayload?.chatgpt_account_id)
    const plan = str(authClaim?.chatgpt_plan_type ?? idPayload?.chatgpt_plan_type)
    return {
      id: stableId(`oauth:codex:${accountId ?? email ?? accessToken.slice(0, 16)}`),
      provider: 'codex',
      source: 'oauth',
      label: email ? `Codex (${email})` : 'ChatGPT / Codex',
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(accountId ? { accountId } : {}),
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresIn ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      status: 'idle'
    }
  }

  private async refreshAccessToken(account: StoredAccount): Promise<boolean> {
    if (!account.refreshToken) return false
    if (account.provider === 'claude') {
      const res = await this.fetchFn(CLAUDE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: account.refreshToken,
          client_id: CLAUDE_CLIENT_ID
        }),
        signal: AbortSignal.timeout(15_000)
      })
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
      const token = str(body.access_token)
      if (!res.ok || !token) return false
      account.accessToken = token
      if (str(body.refresh_token)) account.refreshToken = str(body.refresh_token)
      const expiresIn = num(body.expires_in)
      if (expiresIn) account.expiresAt = this.now() + expiresIn * 1000
      return true
    }
    if (account.provider === 'codex' || account.provider === 'antigravity') {
      const google = account.provider === 'antigravity'
      const res = await this.fetchFn(google ? GOOGLE_TOKEN_URL : CODEX_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: account.refreshToken,
          client_id: google ? GOOGLE_CLIENT_ID : CODEX_CLIENT_ID,
          ...(google ? { client_secret: GOOGLE_CLIENT_SECRET } : {})
        }).toString(),
        signal: AbortSignal.timeout(15_000)
      })
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
      const token = str(body.access_token)
      if (!res.ok || !token) return false
      account.accessToken = token
      if (str(body.refresh_token)) account.refreshToken = str(body.refresh_token)
      const expiresIn = num(body.expires_in)
      if (expiresIn) account.expiresAt = this.now() + expiresIn * 1000
      return true
    }
    return false
  }

  // ---- 配额查询 ----

  async refreshQuota(accountId?: string): Promise<SubscriptionAccountView[]> {
    const accounts = this.mergedAccounts()
    const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts
    await Promise.all(targets.map((acc) => this.refreshOne(acc)))
    return this.list()
  }

  private async refreshOne(account: StoredAccount): Promise<void> {
    const ts = this.now()
    try {
      if (account.expiresAt && account.expiresAt <= ts + 60_000 && account.refreshToken) {
        await this.refreshAccessToken(account).catch(() => false)
      }
      const quota = await this.fetchProviderQuota(account, false)
      account.quota = quota
      if (quota.plan) account.plan = quota.plan
      if (quota.email) {
        account.email = quota.email
        if (!account.label.includes(quota.email)) {
          account.label = `${PROVIDER_DEFAULT_LABELS[account.provider]} (${quota.email})`
        }
      }
      account.lastCheckedAt = quota.checkedAt
      account.status = 'ok'
      delete account.error
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err)
      let message = rawMessage
      for (const secret of [account.accessToken, account.refreshToken]) if (secret) message = message.split(secret).join('[已隐藏]')
      account.lastCheckedAt = ts
      account.error = message
      account.status = /401|expired|失效|过期/i.test(message) ? 'expired' : 'error'
    }
    const alerts: QuotaAlert[] = []
    if (account.status === 'ok') {
      // 三档剩余预警状态机：按窗口记账已提醒档位，跨档合并只发最严重一条，配额重置自动 re-arm
      const prevAccountMap: Record<string, QuotaAlertLevel[]> = {}
      for (const [windowId, levels] of Object.entries(this.state.alertedTiers[account.id] ?? {})) {
        if (!Array.isArray(levels)) continue
        const cleaned = [...new Set(levels.filter(isAlertLevel))]
        if (cleaned.length > 0) prevAccountMap[windowId] = cleaned
      }
      const present = new Map(account.quota?.windows.map((window) => [window.id, window]) ?? [])
      const nextAccountMap: Record<string, QuotaAlertLevel[]> = {}
      for (const window of account.quota?.windows ?? []) {
        const rem = quotaWindowRemainingPercent(window)
        const prevLevels = prevAccountMap[window.id] ?? []
        if (rem === null) {
          // 无剩余量口径：保留该窗口原有记账不误删
          if (prevLevels.length > 0) nextAccountMap[window.id] = prevLevels
          continue
        }
        // re-arm：只保留仍在阈值以内的旧档位，剩余量恢复到阈值之上（如配额重置）自动释放
        const stillTriggered = prevLevels.filter((lv) => rem <= this.state.alertTiers[lv].remainingPercent)
        // 当前已启用的命中档位（tier1 → tier2 → tier3）
        const crossed = quotaWindowCrossedAlertLevels(window, this.state.alertTiers)
        const newlyCrossed = crossed.filter((lv) => !stillTriggered.includes(lv))
        if (newlyCrossed.length > 0) {
          // 一次跨越多档只发最严重一条，其余档位一并记账，避免下次刷新重复补发
          const top = newlyCrossed[newlyCrossed.length - 1]
          alerts.push({
            accountId: account.id,
            accountLabel: account.label,
            provider: account.provider,
            window,
            level: top,
            thresholdRemainingPercent: this.state.alertTiers[top].remainingPercent
          })
        }
        const nextLevels = QUOTA_ALERT_LEVELS.filter((lv) => stillTriggered.includes(lv) || crossed.includes(lv))
        if (nextLevels.length > 0) nextAccountMap[window.id] = nextLevels
      }
      // 上次记账但本次快照缺失的窗口：保持原记录不丢（与旧 unresolved 语义一致）
      for (const [windowId, levels] of Object.entries(prevAccountMap)) {
        if (!present.has(windowId) && !nextAccountMap[windowId]) nextAccountMap[windowId] = levels
      }
      if (Object.keys(nextAccountMap).length > 0) this.state.alertedTiers[account.id] = nextAccountMap
      else delete this.state.alertedTiers[account.id]
    }
    this.persistAccountResult(account)
    this.observer?.(alerts)
  }

  private async fetchProviderQuota(account: StoredAccount, isRetry: boolean): Promise<SubscriptionQuota> {
    const now = this.now()
    if (account.provider === 'claude') {
      const headers = {
        Authorization: `Bearer ${account.accessToken}`,
        'Content-Type': 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-cli/2.1.280 (external, cli)'
      }
      const res = await this.fetchFn(CLAUDE_USAGE_URL, { headers, signal: AbortSignal.timeout(15_000) })
      if (res.status === 401 && !isRetry && await this.refreshAccessToken(account)) {
        return this.fetchProviderQuota(account, true)
      }
      if (!res.ok) throw new Error(quotaHttpError(res.status, 'Claude'))
      const usageJson = await res.json()
      let profileJson: unknown
      if (!account.email || !account.plan) {
        try {
          const profRes = await this.fetchFn(CLAUDE_PROFILE_URL, { headers, signal: AbortSignal.timeout(8_000) })
          if (profRes.ok) profileJson = await profRes.json()
        } catch {}
      }
      return parseClaudeQuota(usageJson, profileJson, now)
    }

    if (account.provider === 'codex') {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${account.accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) (codex-tui; 0.149.1)'
      }
      if (account.accountId) headers['ChatGPT-Account-Id'] = account.accountId
      const res = await this.fetchFn(CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(15_000) })
      if (res.status === 401 && !isRetry && await this.refreshAccessToken(account)) {
        return this.fetchProviderQuota(account, true)
      }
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
        const tierRes = await this.fetchFn(ANTIGRAVITY_LOAD_CODE_ASSIST_URL, {
          method: 'POST',
          headers,
          body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
          signal: AbortSignal.timeout(10_000)
        })
        if (tierRes.ok) tierRaw = await tierRes.json()
      } catch {}
      if (isRecord(tierRaw)) {
        const project = tierRaw.cloudaicompanionProject
        account.projectId = str(project) ?? (isRecord(project) ? str(project.id) : undefined) ?? account.projectId
      }
      let lastError = 'Antigravity 配额接口无响应'
      // 订阅方案决定可用窗口，单独一条周额度也可以是完整结果。
      let sawEmptyOk = false
      for (const url of ANTIGRAVITY_QUOTA_URLS) {
        try {
          const res = await this.fetchFn(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(account.projectId ? { project: account.projectId } : {}),
            signal: AbortSignal.timeout(12_000)
          })
          if (res.ok) {
            const quota = parseAntigravityQuota(await res.json(), tierRaw, now)
            if (quota.windows.length) return quota
            sawEmptyOk = true
            continue
          }
          if (res.status === 401 && !isRetry && await this.refreshAccessToken(account)) return this.fetchProviderQuota(account, true)
          lastError = quotaHttpError(res.status, 'Antigravity')
          if (res.status === 401 || res.status === 403 || res.status === 429) break
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err)
        }
      }
      throw new Error(sawEmptyOk ? 'Antigravity 配额接口返回空数据（HTTP 200 无任何配额窗口）' : lastError)
    }

    if (account.provider === 'glm') {
      const base = account.region === 'intl' ? 'https://api.z.ai' : 'https://open.bigmodel.cn'
      // 该接口的 Key 是裸串直接放 Authorization（不带 Bearer），官方 usage 插件与 cc-switch 脚本同此写法
      const res = await this.fetchFn(`${base}/api/monitor/usage/quota/limit`, {
        headers: { Authorization: account.accessToken, 'Accept-Language': 'en-US,en', 'Content-Type': 'application/json', Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000)
      })
      if (res.status === 401 || res.status === 403) throw new Error('GLM API Key 无效或没有 Coding Plan 权限')
      if (!res.ok) throw new Error(`GLM 配额查询失败 (HTTP ${res.status})`)
      const raw: unknown = await res.json()
      // 鉴权失败不走 HTTP 状态码：200 + success:false（code 1001），原因在 msg 里
      if (isRecord(raw) && raw.success === false) {
        const reason = str(raw.msg)
        throw new Error(`GLM API Key 无效或没有 Coding Plan 权限${reason ? `：${reason}` : ''}`)
      }
      if (!isRecord(raw) || !isRecord(raw.data) || !Array.isArray(raw.data.limits)) {
        throw new Error('GLM 配额响应无效，请检查 Coding Plan 权限')
      }
      const quota = parseGlmQuota(raw, now)
      if (quota.plan?.includes(account.accessToken)) delete quota.plan
      return quota
    }

    if (account.provider === 'deepseek') {
      const res = await this.fetchFn(DEEPSEEK_BALANCE_URL, {
        headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000)
      })
      if (res.status === 401 || res.status === 403) throw new Error('DeepSeek API Key 无效或已失效')
      if (!res.ok) throw new Error(`DeepSeek 余额查询失败 (HTTP ${res.status})`)
      const raw: unknown = await res.json().catch(() => null)
      if (!isRecord(raw) || !Array.isArray(raw.balance_infos)) throw new Error('DeepSeek 余额响应无效')
      return parseDeepSeekBalance(raw, now)
    }

    // Kimi Code
    const headers = { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' }
    let lastError = 'Kimi 配额接口无响应'
    for (const url of KIMI_USAGE_URLS) {
      try {
        const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(12_000) })
        if (res.ok) return parseKimiQuota(await res.json(), now)
        lastError = quotaHttpError(res.status, 'Kimi')
        if (res.status === 401 || res.status === 403) break
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
    }
    throw new Error(lastError)
  }

  // ---- API 预设探测（复用 AgentDeck 预设列表，测延迟/模型数/OpenRouter 与 DeepSeek 余额） ----

  async probePreset(preset: ApiPreset): Promise<PresetProbeResult> {
    const started = this.now()
    const base = preset.baseURL.replace(/\/+$/, '').replace(/\/v1$/, '')
    const headers: Record<string, string> = {
      Authorization: `Bearer ${preset.apiKey}`,
      'x-api-key': preset.apiKey,
      'anthropic-version': '2023-06-01'
    }
    let modelCount: number | undefined
    let modelsSample: string[] | undefined
    let lastError = ''
    for (const url of [`${base}/v1/models`, `${base}/models`]) {
      try {
        const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) })
        if (!res.ok) {
          lastError = `HTTP ${res.status}`
          continue
        }
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
        const rawList = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
        const models = [...new Set(rawList.map((m) => (typeof m === 'string' ? m : isRecord(m) ? str(m.id ?? m.name) ?? '' : '')).filter(Boolean))].sort()
        modelCount = models.length
        modelsSample = models.slice(0, 6)
        lastError = ''
        break
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
    }
    if (modelCount === undefined) {
      return {
        presetId: preset.id,
        ok: false,
        latencyMs: Math.max(0, this.now() - started),
        error: lastError || '连接失败',
        checkedAt: this.now()
      }
    }
    let balance: string | undefined
    if (/openrouter\.ai/i.test(preset.baseURL)) {
      try {
        const creditsRes = await this.fetchFn('https://openrouter.ai/api/v1/credits', {
          headers: { Authorization: `Bearer ${preset.apiKey}` },
          signal: AbortSignal.timeout(6_000)
        })
        if (creditsRes.ok) {
          const payload = (await creditsRes.json().catch(() => ({}))) as Record<string, unknown>
          const d = isRecord(payload.data) ? payload.data : payload
          const total = num(d.total_credits)
          const usage = num(d.total_usage)
          if (total !== undefined && usage !== undefined) {
            balance = `剩余 $${Math.max(0, total - usage).toFixed(2)}（已用 $${usage.toFixed(2)}）`
          }
        }
      } catch {}
    } else if (DEEPSEEK_BALANCE_HOST.test(base)) {
      try {
        const balanceRes = await this.fetchFn(DEEPSEEK_BALANCE_URL, {
          headers: { Authorization: `Bearer ${preset.apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(6_000)
        })
        if (balanceRes.ok) {
          const quota = parseDeepSeekBalance(await balanceRes.json().catch(() => null), this.now())
          if (quota.credits?.remaining) balance = `余额 ${quota.credits.remaining}${quota.credits.detail ? `（${quota.credits.detail}）` : ''}`
        }
      } catch {}
    }
    return {
      presetId: preset.id,
      ok: true,
      latencyMs: Math.max(0, this.now() - started),
      modelCount,
      modelsSample,
      ...(balance ? { balance } : {}),
      checkedAt: this.now()
    }
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      this.cleanupSessionTransport(session)
    }
    this.sessions.clear()
  }
}
