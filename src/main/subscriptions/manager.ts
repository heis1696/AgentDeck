// SubscriptionManager 核心类：负责凭据持久化、OAuth PKCE 登录、配额刷新、三档预警与预设探测。

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { ApiPreset } from '../presets'
import { systemFetch } from '../net-fetch'
import { atomicWriteJson } from '../persistence'
import { DEFAULT_QUOTA_THRESHOLD, cloneDefaultQuotaAlertTiers, isValidQuotaAlertTiers, isValidQuotaThreshold, normalizeQuotaAlertTiers, quotaWindowRemainingPercent } from '../../shared/subscriptions'
import type { QuotaAlert, QuotaAlertLevel, QuotaAlertTiers } from '../../shared/subscriptions'
import type { OAuthStartResult, OAuthStatusResult, PresetProbeResult, SubscriptionAccountView, SubscriptionProvider, SubscriptionQuota } from '../../shared/subscriptions'
import type { AccountGeneration, StoredAccount, PersistedState, OAuthSession, SubscriptionManagerOptions } from './types'
import { CLAUDE_CLIENT_ID, CLAUDE_AUTH_URL, CLAUDE_REDIRECT_URI, CLAUDE_TOKEN_URL, CODEX_CLIENT_ID, CODEX_AUTH_URL, CODEX_REDIRECT_PORT, CODEX_REDIRECT_URI, CODEX_TOKEN_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_TOKEN_URL, ANTIGRAVITY_PORT, ANTIGRAVITY_LOAD_CODE_ASSIST_URL, DEEPSEEK_BALANCE_URL, DEEPSEEK_BALANCE_HOST, PROVIDER_DEFAULT_LABELS, VALID_PROVIDERS } from './constants'
import { isRecord, str, num, sanitizeAlertedTiers, decodeJwtPayload, stableId, escapeHtml, toPublicView, safeQuota, redactSecrets } from './utils'
import { parseAntigravityQuota, parseDeepSeekBalance } from './quota-parsers'
import { parseAuthJsonContent, discoverLocalCredentials } from './credentials'
import { OAuthRefreshes } from './oauth-refresh'
import { fetchProviderQuota } from './provider-quota'
import { EmptyQuotaError, QuotaRateLimit, requestQuotaEndpoint } from './quota-http'
import { applyQuotaAttempt, latestQuotaTime, quotaState, restoreLegacyObservation } from './quota-observation'
import type { QuotaAttempt } from './quota-observation'
import { collectQuotaAlerts } from './quota-alerts'
import { projectWindowTrend, pruneRemovedWindowSamples, recordQuotaSamples, sanitizeQuotaSamples } from './quota-trend'

export class SubscriptionManager {
  private readonly storeFile: string
  private readonly homedir: string
  private readonly openExternal?: (url: string) => void | Promise<void>
  private readonly encrypt: (plain: string) => string
  private readonly decrypt: (cipher: string) => string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private state: PersistedState
  private observer?: (alerts: QuotaAlert[], accounts?: SubscriptionAccountView[]) => void
  private readonly sessions = new Map<string, OAuthSession>()
  private readonly generations = new Map<string, AccountGeneration>()
  private readonly oauthRefreshes: OAuthRefreshes

  constructor(options: SubscriptionManagerOptions) {
    this.storeFile = path.join(options.storageDir, 'subscription-accounts.json')
    this.homedir = options.homedir ?? os.homedir()
    this.openExternal = options.openExternal
    this.encrypt = options.encrypt ?? ((plain) => plain)
    this.decrypt = options.decrypt ?? ((cipher) => cipher)
    this.fetchFn = options.fetchFn ?? systemFetch
    this.now = options.now ?? (() => Date.now())
    this.state = this.loadState()
    for (const account of this.state.accounts) this.generations.set(account.id, { account })
    this.oauthRefreshes = new OAuthRefreshes(this.fetchFn, this.now, matches => {
      const aliases = this.state.accounts.filter(matches)
      return credentials => this.saveRotatedCredentials(aliases.filter(matches), credentials)
    })
  }

  private loadState(): PersistedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.storeFile, 'utf8')) as Partial<PersistedState>
      const accounts = Array.isArray(raw.accounts)
        ? raw.accounts
            .filter((item): item is StoredAccount => isRecord(item) && typeof item.id === 'string' && VALID_PROVIDERS.has(item.provider as SubscriptionProvider))
            .map((item) => restoreLegacyObservation({
              ...item,
              accessToken: this.decrypt(item.accessToken),
              ...(item.refreshToken ? { refreshToken: this.decrypt(item.refreshToken) } : {})
            }))
        : []
      const dismissedExternalIds = Array.isArray(raw.dismissedExternalIds) ? raw.dismissedExternalIds.filter((x): x is string => typeof x === 'string') : []
      const externalSnapshots = isRecord(raw.externalSnapshots) ? (raw.externalSnapshots as PersistedState['externalSnapshots']) : {}
      const validIds = new Set<string>([...accounts.map((a) => a.id), ...Object.keys(externalSnapshots)])
      return {
        accounts,
        dismissedExternalIds,
        externalSnapshots,
        quotaThreshold: isValidQuotaThreshold(raw.quotaThreshold) ? raw.quotaThreshold : DEFAULT_QUOTA_THRESHOLD,
        alertedWindows: isRecord(raw.alertedWindows) ? raw.alertedWindows as Record<string, string[]> : {},
        alertTiers: normalizeQuotaAlertTiers(raw.alertTiers),
        alertedTiers: sanitizeAlertedTiers(raw.alertedTiers),
        quotaSamples: sanitizeQuotaSamples(raw.quotaSamples, validIds)
      }
    } catch {
      return { accounts: [], dismissedExternalIds: [], externalSnapshots: {}, quotaThreshold: DEFAULT_QUOTA_THRESHOLD, alertedWindows: {}, alertTiers: cloneDefaultQuotaAlertTiers(), alertedTiers: {}, quotaSamples: {} }
    }
  }

  private saveState(): void {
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
      externalSnapshots: this.state.externalSnapshots,
      quotaSamples: this.state.quotaSamples
    }
    atomicWriteJson(this.storeFile, encrypted, { mode: 0o600 })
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
    const { accounts } = this.mergedAccounts()
    const quotaById = new Map<string, SubscriptionQuota | undefined>(accounts.map(({ account }) => [account.id, account.quota]))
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
    this.observer?.([], this.publicAccounts(accounts))
    return this.getAlertTiers()
  }

  setObserver(observer: (alerts: QuotaAlert[], accounts?: SubscriptionAccountView[]) => void): void { this.observer = observer }

  private mergedAccounts(discovered = discoverLocalCredentials(this.homedir, this.now())): { accounts: AccountGeneration[]; externalChanged: boolean } {
    const dismissed = new Set(this.state.dismissedExternalIds)
    const managedIds = new Set(this.state.accounts.map((a) => a.id))
    const external = discovered.filter(acc => !dismissed.has(acc.id) && !managedIds.has(acc.id) && !this.state.accounts.some(managed =>
      managed.provider === 'antigravity' && acc.provider === managed.provider && !!managed.email && managed.email.toLowerCase() === acc.email?.toLowerCase()))
    const externalIds = new Set(external.map(acc => acc.id))
    let externalChanged = false
    let dirty = false
    for (const [id, generation] of this.generations) {
      if (!generation.fingerprint || externalIds.has(id)) continue
      this.generations.delete(id)
      externalChanged = true
      dirty = this.clearQuotaHistory(id) || dirty
    }
    for (const id of Object.keys(this.state.externalSnapshots)) {
      if (externalIds.has(id)) continue
      if (managedIds.has(id)) delete this.state.externalSnapshots[id]
      else this.clearQuotaHistory(id)
      dirty = true
    }
    for (const id of Object.keys(this.state.quotaSamples)) {
      if (managedIds.has(id) || externalIds.has(id)) continue
      delete this.state.quotaSamples[id]
      dirty = true
    }
    const accounts = this.state.accounts.map(account => this.generations.get(account.id)!)
    for (const { fingerprint, ...account } of external) {
      const current = this.generations.get(account.id)
      if (current?.fingerprint === fingerprint) {
        if (current.account.lastAttemptAt === undefined) current.account.status = account.status
        accounts.push(current)
        continue
      }
      const snapshot = this.state.externalSnapshots[account.id]
      if (!current && snapshot?.fingerprint === fingerprint) {
        Object.assign(account, quotaState(snapshot), { source: account.source })
        account.plan = account.quota?.plan ?? account.plan
        account.email = account.quota?.email ?? account.email
      } else {
        dirty = this.clearQuotaHistory(account.id) || dirty
      }
      const generation = { account, fingerprint }
      this.generations.set(account.id, generation)
      accounts.push(generation)
      externalChanged = true
    }
    if (dirty) this.saveState()
    return { accounts, externalChanged }
  }

  private publicAccounts(accounts: AccountGeneration[]): SubscriptionAccountView[] {
    const now = this.now()
    return accounts.map(({ account, fingerprint }) =>
      toPublicView(account, (window, acc) => projectWindowTrend(this.state.quotaSamples, acc, window, now, fingerprint))
    )
  }

  list(): SubscriptionAccountView[] {
    return this.publicAccounts(this.mergedAccounts().accounts)
  }

  /** 仅在主进程内比对实际连接使用的凭据。找不到对应的预设账户时不能回退到本地登录。 */
  accountsForAutomation(agent: { model?: string; presetId?: string } | undefined, presets: readonly ApiPreset[]): SubscriptionAccountView[] {
    const preset = agent?.model && agent.presetId ? presets.find(item => item.id === agent.presetId) : undefined
    if (!preset) return this.list()
    return this.publicAccounts(this.mergedAccounts().accounts.filter(({ account }) => !!preset.apiKey && account.accessToken === preset.apiKey))
  }

  scanLocal(): { accounts: SubscriptionAccountView[]; discoveredCount: number } {
    this.state.dismissedExternalIds = []
    const discovered = discoverLocalCredentials(this.homedir, this.now())
    const { accounts } = this.mergedAccounts(discovered)
    this.saveState()
    return { accounts: this.publicAccounts(accounts), discoveredCount: discovered.length }
  }

  importFromText(rawText: string, filePath?: string): { ok: boolean; account?: SubscriptionAccountView; error?: string } {
    const parsed = parseAuthJsonContent(rawText, undefined, filePath, 'manual', this.now())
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
      this.generations.delete(accountId)
      this.clearQuotaHistory(accountId)
      this.saveState()
      return { ok: true }
    }
    if (!this.state.dismissedExternalIds.includes(accountId)) {
      this.state.dismissedExternalIds.push(accountId)
      this.generations.delete(accountId)
      this.clearQuotaHistory(accountId)
      this.saveState()
    }
    return { ok: true }
  }

  private clearQuotaHistory(id: string): boolean {
    const hadHistory = !!(this.state.alertedTiers[id] || this.state.alertedWindows[id] || this.state.externalSnapshots[id] || this.state.quotaSamples[id])
    delete this.state.alertedTiers[id]
    delete this.state.alertedWindows[id]
    delete this.state.externalSnapshots[id]
    delete this.state.quotaSamples[id]
    return hadHistory
  }

  private upsertManagedAccount(account: StoredAccount): void {
    const idx = this.state.accounts.findIndex((item) => item.id === account.id ||
      (account.provider === 'antigravity' && item.provider === account.provider && !!account.email && item.email?.toLowerCase() === account.email.toLowerCase()))
    if (idx >= 0) {
      account.id = this.state.accounts[idx].id
      this.state.accounts[idx] = account
    }
    else this.state.accounts.push(account)
    this.clearQuotaHistory(account.id)
    this.generations.set(account.id, { account })
    this.saveState()
    this.observer?.([])
  }

  private saveRotatedCredentials(aliases: StoredAccount[], credentials: Pick<StoredAccount, 'accessToken' | 'refreshToken' | 'expiresAt'>): void {
    const changed = aliases.filter(account => this.generations.get(account.id)?.account === account &&
      (account.accessToken !== credentials.accessToken || account.refreshToken !== credentials.refreshToken || account.expiresAt !== credentials.expiresAt))
    for (const account of changed) Object.assign(account, credentials)
    if (changed.length) this.saveState()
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
        const accounts = await this.refreshQuota(account.id)
        const view = accounts.find(item => item.id === account.id)
        if (!view || this.generations.get(account.id)?.account !== account) throw new Error('OAuth 登录账户已变更')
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

  // ---- 配额查询 ----

  async refreshQuota(accountId?: string): Promise<SubscriptionAccountView[]> {
    const initial = this.mergedAccounts()
    const at = this.now()
    const joined = new Set<Promise<SubscriptionAccountView[]>>()
    const owned: AccountGeneration[] = []
    for (const generation of initial.accounts) {
      const { account, batch } = generation
      if (accountId && account.id !== accountId) continue
      if (batch) joined.add(batch)
      else if ((account.retryAt ?? -Infinity) <= at && latestQuotaTime(account) <= at) owned.push(generation)
    }
    if (!owned.length) {
      if (joined.size) {
        let accounts: SubscriptionAccountView[] = []
        await Promise.all([...joined].map(async batch => { accounts = await batch }))
        return accounts
      }
      const accounts = this.publicAccounts(initial.accounts)
      if (initial.externalChanged) this.observer?.([], accounts)
      return accounts
    }

    // 先登记所有参与账户，再并发采集。加入已有批次的调用复用其结果及发布。
    const batch = Promise.resolve().then(async () => {
      try {
        const [attempts] = await Promise.all([
          Promise.all(owned.map(generation => this.collectQuota(generation, at))),
          Promise.allSettled(joined)
        ])
        // 每批只复查一次外部文件，之后同步核验、提交和投影。
        const final = this.mergedAccounts()
        const alerts: QuotaAlert[] = []
        let applied = false
        const commitNow = this.now()
        for (const [index, generation] of owned.entries()) {
          const { account, fingerprint } = generation
          const attempt = attempts[index]
          if (this.generations.get(account.id) !== generation || attempt.at < latestQuotaTime(account)) continue
          const fresh = applyQuotaAttempt(account, attempt)
          if (fresh.length > 0 && attempt.at <= commitNow) {
            recordQuotaSamples(this.state.quotaSamples, account, fresh, fingerprint)
          }
          if (account.status === 'ok' && account.quota?.quality === 'valid') {
            pruneRemovedWindowSamples(this.state.quotaSamples, account)
          }
          alerts.push(...collectQuotaAlerts(account, fresh, this.state))
          if (fingerprint) this.state.externalSnapshots[account.id] = { ...quotaState(account), fingerprint }
          applied = true
        }
        if (applied) this.saveState()
        const accounts = this.publicAccounts(final.accounts)
        if (applied || final.externalChanged) this.observer?.(alerts, accounts)
        return accounts
      } finally {
        for (const generation of owned) {
          if (generation.batch === batch) delete generation.batch
        }
      }
    })
    for (const generation of owned) generation.batch = batch
    return batch
  }

  private async collectQuota(generation: AccountGeneration, at: number): Promise<QuotaAttempt> {
    const { account, fingerprint } = generation
    const draft = { ...account }
    const current = () => this.generations.get(account.id) === generation
    const secrets = new Set([draft.accessToken, draft.refreshToken ?? ''])
    const makeRedactor = () => redactSecrets([...secrets, account.accessToken, account.refreshToken ?? ''])
    const useCredentials = (credentials: Pick<StoredAccount, 'accessToken' | 'refreshToken' | 'expiresAt'>) => {
      secrets.add(credentials.accessToken)
      if (credentials.refreshToken) secrets.add(credentials.refreshToken)
      if (!fingerprint) this.saveRotatedCredentials([account], credentials)
      Object.assign(draft, credentials)
    }
    let refreshTried = false
    const refreshToken = async (): Promise<boolean> => {
      if (refreshTried || !current() || !draft.refreshToken) return false
      refreshTried = true
      const credentials = await this.oauthRefreshes.refresh(draft)
      if (!credentials || !current()) return false
      useCredentials(credentials)
      return true
    }
    try {
      const rotated = this.oauthRefreshes.latestFor(draft)
      if (rotated) useCredentials(rotated)
      if (draft.expiresAt !== undefined && draft.expiresAt <= at + 60_000) await refreshToken()
      const quota = await fetchProviderQuota(draft, {
        observedAt: at, refreshToken,
        request: (label, url, options) => {
          if (!current()) throw new Error('配额账户凭据已变更')
          return requestQuotaEndpoint(this.fetchFn, this.now, label, url, options)
        }
      })
      const redact = makeRedactor()
      const projectId = draft.projectId && redact(draft.projectId) === draft.projectId ? draft.projectId : undefined
      return { at, quota: safeQuota(quota, redact), projectId }
    } catch (error) {
      const redacted = makeRedactor()(error instanceof Error ? error.message : String(error))
      if (error instanceof QuotaRateLimit) return { at, error: redacted, reason: 'rate-limited', cooldown: error.cooldown }
      const reason = error instanceof EmptyQuotaError ? 'empty' : /401|expired|失效|过期/i.test(redacted) ? 'expired' : 'error'
      return { at, error: redacted, reason }
    }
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
