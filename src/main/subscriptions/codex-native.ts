import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SubscriptionQuota } from '../../shared/subscriptions'
import { resolveCli } from '../backends/cli-locator'
import { CodexRpcConnection, CodexRpcError } from '../backends/codex-rpc'
import { CODEX_USAGE_URL } from './constants'
import { parseAuthJsonContent } from './credentials'
import { QuotaRateLimit } from './quota-http'
import { quotaQuality } from './quota-observation'
import { parseCodexQuota } from './quota-parsers'
import type { StoredAccount } from './types'
import { digest, isRecord, str } from './utils'

const MAX_AUTH_BYTES = 256 * 1024

function sameEmail(left: unknown, right: string): boolean {
  return str(left)?.trim().toLowerCase() === right.trim().toLowerCase()
}

function nativeHome(sourcePath: string): string | undefined {
  const configured = process.env.CODEX_HOME
  if (!path.isAbsolute(sourcePath) || (configured !== undefined && !path.isAbsolute(configured))) return
  const home = fs.realpathSync(configured ?? path.join(os.homedir(), '.codex'))
  const expected = path.join(home, 'auth.json')
  // Reject symlinked auth files and files from imported, proxy or other CLI homes.
  if (fs.realpathSync(sourcePath) === expected && fs.lstatSync(sourcePath).isFile()) return home
  return undefined
}

function snapshot(account: StoredAccount, filename: string, now: number): string | undefined {
  const fd = fs.openSync(filename, 'r')
  try {
    const stat = fs.fstatSync(fd)
    const entry = fs.lstatSync(filename)
    if (!stat.isFile() || !entry.isFile() || entry.dev !== stat.dev || entry.ino !== stat.ino || stat.size > MAX_AUTH_BYTES) return
    const buffer = Buffer.allocUnsafe(MAX_AUTH_BYTES + 1)
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0)
    if (count !== stat.size) return
    const raw = buffer.toString('utf8', 0, count)
    const json: unknown = JSON.parse(raw)
    if (!isRecord(json) || !isRecord(json.tokens) || str(json.tokens.account_id) !== account.accountId
      || (json.auth_mode !== undefined && json.auth_mode !== 'chatgpt')) return
    const parsed = parseAuthJsonContent(raw, 'codex', filename, 'local-cli', now)
    if (parsed?.accessToken === account.accessToken && parsed.accountId === account.accountId
      && account.email && sameEmail(parsed.email, account.email)) {
      return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${digest(raw)}`
    }
  } finally {
    fs.closeSync(fd)
  }
}

function nativeRateLimit(error: unknown, now: number): QuotaRateLimit | undefined {
  if (!(error instanceof CodexRpcError)) return
  const data = isRecord(error.data) ? error.data : {}
  const status = data.status ?? data.statusCode ?? data.httpStatusCode
  if (error.code !== 429 && status !== 429 && status !== '429'
    && !/\b429\b|too many requests|rate[ _-]?limit(?:ed|ing|[ _-]exceeded)|usage limit reached/i.test(error.message)) return
  const retryAfter = data.retryAfterSeconds
  const delay = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
    ? Math.min(3600, retryAfter) : 60
  return new QuotaRateLimit({ endpoint: CODEX_USAGE_URL, retryAt: now + delay * 1000 }, 'Codex')
}

function mapWindow(raw: unknown) {
  if (!isRecord(raw)) return undefined
  const { usedPercent, windowDurationMins, resetsAt } = raw
  return {
    usedPercent: typeof usedPercent === 'number' && Number.isFinite(usedPercent) ? usedPercent : undefined,
    limitWindowSeconds: typeof windowDurationMins === 'number' && Number.isFinite(windowDurationMins) && windowDurationMins > 0 ? windowDurationMins * 60 : undefined,
    resetAt: typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : undefined
  }
}

function nativeQuota(limits: Record<string, unknown>, plan: unknown, now: number): SubscriptionQuota {
  const single = isRecord(limits.rateLimits) ? limits.rateLimits : undefined
  const buckets = isRecord(limits.rateLimitsByLimitId)
    ? Object.entries(limits.rateLimitsByLimitId)
    : single ? [[str(single.limitId) ?? 'codex', single] as const] : []
  const quota = parseCodexQuota({ planType: plan }, now)
  for (const [id, bucket] of buckets.slice(0, 64)) {
    if (!isRecord(bucket) || !id || id.length > 128 || (bucket.limitId != null && bucket.limitId !== id)) continue
    const window = { primaryWindow: mapWindow(bucket.primary), secondaryWindow: mapWindow(bucket.secondary) }
    const { credits } = bucket
    const reading = parseCodexQuota({
      planType: bucket.planType ?? plan,
      rateLimit: window,
      credits: id === 'codex' && isRecord(credits)
        ? { has_credits: credits.hasCredits, unlimited: credits.unlimited, balance: credits.balance }
        : undefined
    }, now)
    if (id === 'codex') {
      quota.plan = reading.plan
      if (reading.credits) quota.credits = reading.credits
      quota.windows.unshift(...reading.windows)
    } else {
      const label = (str(bucket.limitName) ?? id).slice(0, 100)
      quota.windows.push(...reading.windows.map(window => ({
        ...window, id: `codex-native-${id}-${window.id}`, label: `${label} ${window.label}`
      })))
    }
  }
  return quota
}

/** Run inside the subscription manager's existing account generation and cooldown. */
export async function readNativeCodexQuota(account: StoredAccount, now: number): Promise<SubscriptionQuota | undefined> {
  if (account.provider !== 'codex' || account.source !== 'local-cli' || !account.sourcePath || !account.accountId || !account.email) return
  const { sourcePath } = account
  let home: string | undefined
  let initial: string | undefined
  try {
    home = nativeHome(sourcePath)
    if (home) initial = snapshot(account, sourcePath, now)
  } catch { return }
  if (!home || !initial) return
  const resolved = resolveCli('codex')
  if (!resolved) return

  const unchanged = () => {
    try { return nativeHome(sourcePath) === home && snapshot(account, sourcePath, now) === initial }
    catch { return false }
  }
  const deadline = performance.now() + 8_000
  const timeoutMs = () => Math.max(1, deadline - performance.now())
  let rpc: CodexRpcConnection | undefined
  let requestedLimits = false
  try {
    rpc = new CodexRpcConnection(resolved, {
      cwd: home, env: { CODEX_HOME: home }, args: ['-c', 'cli_auth_credentials_store="file"']
    })
    await rpc.initialize(timeoutMs())
    const identity = await rpc.request('account/read', { refreshToken: false }, { timeoutMs: timeoutMs() })
    if (!unchanged()) throw new Error('Codex 本机凭据在读取期间已变更')
    const login = isRecord(identity) ? identity.account : undefined
    if (!isRecord(login) || login.type !== 'chatgpt' || !sameEmail(login.email, account.email)
      || (login.accountId != null && login.accountId !== account.accountId)) return
    const limits = await rpc.request('account/rateLimits/read', undefined, {
      timeoutMs: timeoutMs(), onWrite: () => { requestedLimits = true }
    })
    if (!unchanged() || (isRecord(limits) && limits.accountId != null && limits.accountId !== account.accountId)) {
      throw new Error('Codex 原生配额账户无法核验')
    }
    if (!isRecord(limits)) return
    const quota = nativeQuota(limits, login.planType, now)
    return quotaQuality(quota) === 'empty' ? undefined : quota
  } catch (error) {
    const cooldown = nativeRateLimit(error, now)
    if (cooldown) throw cooldown
    if (!unchanged()) throw new Error('Codex 本机凭据在读取期间已变更')
    // After an ambiguous request, a second endpoint could evade a rate limit whose reply was lost.
    const unsupported = error instanceof CodexRpcError && (error.code === -32601 ||
      (error.code === -32600 && /unknown (?:method|variant).*account\/rateLimits\/read/i.test(error.message)))
    if (requestedLimits && !unsupported) {
      throw new Error('Codex 原生配额查询失败，未确认读取结果')
    }
    return undefined
  } finally {
    await rpc?.close().catch(() => {})
  }
}
