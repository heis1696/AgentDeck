// 订阅监控内部状态类型与 SubscriptionManager 初始化配置接口。

import http from 'node:http'
import type { QuotaAlertLevel, QuotaAlertTiers } from '../../shared/subscriptions'
import type { SubscriptionAccountView, SubscriptionProvider, SubscriptionQuota, SubscriptionSource } from '../../shared/subscriptions'

export interface StoredAccount {
  id: string
  provider: SubscriptionProvider
  source: SubscriptionSource
  sourcePath?: string
  label: string
  email?: string
  plan?: string
  accountId?: string
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  projectId?: string
  region?: 'cn' | 'intl'
  lastCheckedAt?: number
  quota?: SubscriptionQuota
  error?: string
  status?: 'ok' | 'expired' | 'error' | 'idle'
}

export interface PersistedState {
  accounts: StoredAccount[]
  quotaThreshold: number
  alertedWindows: Record<string, string[]>
  /** 三档剩余配额预警配置（旧文件缺少时经 normalizeQuotaAlertTiers 回落默认 50/25/5 全开） */
  alertTiers: QuotaAlertTiers
  /** 三档预警去重记账：accountId -> windowId -> 已提醒档位[]（旧文件缺少时初始化为 {}） */
  alertedTiers: Record<string, Record<string, QuotaAlertLevel[]>>
  /** 用户主动移除的外部发现条目 ID，避免每次 list() 又自动冒出来；scanLocal 会清空重扫 */
  dismissedExternalIds: string[]
  /** 仅缓存外部发现账号最近一次配额快照与报错，不复制其 token */
  externalSnapshots: Record<string, { lastCheckedAt?: number; quota?: SubscriptionQuota; error?: string; status?: StoredAccount['status'] }>
}

export interface OAuthSession {
  id: string
  provider: 'claude' | 'codex' | 'antigravity'
  mode: 'loopback' | 'manual-code'
  verifier: string
  state: string
  redirectUri: string
  status: 'pending' | 'completed' | 'failed' | 'cancelled'
  finishedAt?: number
  account?: SubscriptionAccountView
  error?: string
  server?: http.Server
  timer?: NodeJS.Timeout
  /** 换取凭证单飞句柄：防浏览器刷新/手动补贴并发重复消费一次性 authorization_code */
  exchangePromise?: Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }>
}

export interface SubscriptionManagerOptions {
  storageDir: string
  homedir?: string
  openExternal?: (url: string) => void | Promise<void>
  encrypt?: (plain: string) => string
  decrypt?: (cipher: string) => string
  fetchFn?: typeof fetch
  now?: () => number
}
