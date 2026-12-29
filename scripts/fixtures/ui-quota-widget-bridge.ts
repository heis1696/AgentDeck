/**
 * 订阅配额小窗冒烟假桥（QuotaWidgetApp / App 小窗入口）：在 ui-draft-bridge 的最小桥之上，
 * 按主进程真实行为补齐四块可脚本化状态：
 *
 * - subscriptions —— 账号清单 / 危险线 / subscriptions:updated 广播 / 刷新与扫描（可脚本化成败）；
 * - agyAccount    —— 当前账号快照 + agy-account:changed 广播 + 切换会话（start/submit/cancel 记录与脚本化推进）；
 * - quotaWidget   —— 小窗状态 + quota-widget:state 广播（open/close/toggle/setPinned/openUsageView 全记录）；
 * - settings      —— 主题与字号（settings:updated 广播驱动 html.light 与 --ui-font-size）。
 *
 * 桌面通知不在这里发：api.notify 由冒烟自行替换为记录器，最终断言「零通知」。
 */
import { getDraftBridge } from './ui-draft-bridge'
import { DEFAULT_SETTINGS, type AppSettings } from '../../src/shared/types'
import { cloneDefaultQuotaAlertTiers } from '../../src/shared/subscriptions'
import type {
  AgyAccountStatus,
  AgySwitchSessionView,
  QuotaAlert,
  QuotaAlertTiers,
  QuotaWidgetState,
  SubscriptionAccountView,
  SubscriptionProvider,
  SubscriptionQuota
} from '../../src/shared/subscriptions'

const api = window.agentdeck
void getDraftBridge()

/* ------------------------------------------------------------ subscriptions */

export interface QuotaWindowSeed {
  id: string
  label: string
  usedPercent?: number | null
  remainingPercent?: number | null
  used?: number
  limit?: number
  resetAt?: number
  resetLabel?: string
}

export function makeWindow(seed: QuotaWindowSeed): SubscriptionQuota['windows'][number] {
  return {
    id: seed.id,
    label: seed.label,
    usedPercent: seed.usedPercent ?? null,
    remainingPercent: seed.remainingPercent ?? null,
    ...(seed.used !== undefined ? { used: seed.used } : {}),
    ...(seed.limit !== undefined ? { limit: seed.limit } : {}),
    ...(seed.resetAt !== undefined ? { resetAt: seed.resetAt } : {}),
    ...(seed.resetLabel !== undefined ? { resetLabel: seed.resetLabel } : {})
  }
}

export function makeAccount(seed: Partial<SubscriptionAccountView> & { id: string; provider: SubscriptionProvider; label: string }): SubscriptionAccountView {
  return {
    source: 'oauth',
    status: 'ok',
    lastCheckedAt: Date.now(),
    ...seed
  }
}

let accounts: SubscriptionAccountView[] = []
let threshold = 80
let alertTiers: QuotaAlertTiers = cloneDefaultQuotaAlertTiers()
let alertTiersSaveCalls: QuotaAlertTiers[] = []
let subscriptionsUpdated: ((payload: { accounts: SubscriptionAccountView[]; threshold: number; alertTiers?: QuotaAlertTiers; alerts: QuotaAlert[] }) => void) | null = null
let refreshCalls: Array<string | null> = []
let refreshScript: Array<{ error?: string }> = []
let scanCalls = 0
let scanScript: Array<{ discoveredCount?: number; error?: string }> = []

api.subscriptions = {
  list: async () => accounts,
  getThreshold: async () => threshold,
  setThreshold: async (value) => { threshold = value; return value },
  getAlertTiers: async () => alertTiers,
  setAlertTiers: async (tiers) => {
    alertTiersSaveCalls.push(tiers)
    alertTiers = tiers
    return alertTiers
  },
  onUpdated: (cb) => { subscriptionsUpdated = cb; return () => { subscriptionsUpdated = null } },
  refreshQuota: async (accountId) => {
    refreshCalls.push(accountId ?? null)
    const scripted = refreshScript.shift()
    if (scripted?.error) throw new Error(scripted.error)
    return accounts
  },
  scanLocal: async () => {
    scanCalls++
    const scripted = scanScript.shift()
    if (scripted?.error) throw new Error(scripted.error)
    return { accounts, discoveredCount: scripted?.discoveredCount ?? 0 }
  },
  remove: async () => ({ ok: true })
}

/* ------------------------------------------------------------ agyAccount */

let agyStatusValue: AgyAccountStatus = { installed: true, email: 'primary@antigravity.dev' }
let agyStatusListener: ((status: AgyAccountStatus) => void) | null = null
let switchStartCalls: Array<string | null> = []
let switchSubmitCalls: string[] = []
let switchCancelCalls: string[] = []
let switchStartScript: Array<AgySwitchSessionView | Error | Promise<AgySwitchSessionView>> = []
let switchSubmitScript: Array<AgySwitchSessionView | Error | Promise<AgySwitchSessionView>> = []
let agySessionSeq = 0

api.agyAccount = {
  status: async () => agyStatusValue,
  onStatus: (cb) => { agyStatusListener = cb; return () => { agyStatusListener = null } },
  switchStart: async (targetEmail) => {
    switchStartCalls.push(targetEmail ?? null)
    const scripted = switchStartScript.shift()
    if (scripted instanceof Error) throw scripted
    if (scripted instanceof Promise) return scripted
    if (scripted) {
      // 主进程侧语义：done 即本机 agy CLI 已切到目标账号（广播新状态）
      if (scripted.state === 'done' && scripted.email) agyStatusValue = { installed: true, email: scripted.email }
      return scripted
    }
    agySessionSeq++
    return { sessionId: `agy_s${agySessionSeq}`, state: 'awaiting_code', targetEmail: targetEmail ?? null, authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=demo', email: null, error: null }
  },
  switchSubmit: async (sessionId, code) => {
    switchSubmitCalls.push(code)
    const scripted = switchSubmitScript.shift()
    if (scripted instanceof Error) throw scripted
    if (scripted instanceof Promise) return scripted
    if (scripted) {
      if (scripted.state === 'done' && scripted.email) agyStatusValue = { installed: true, email: scripted.email }
      return scripted
    }
    return { sessionId, state: 'done', targetEmail: null, authUrl: null, email: 'primary@antigravity.dev', error: null }
  },
  switchCancel: async (sessionId) => { switchCancelCalls.push(sessionId); return { ok: true } }
}

/* ------------------------------------------------------------ quotaWidget */

let widgetState: QuotaWidgetState = { open: true, pinned: true, shortcut: 'Alt+Shift+Q', shortcutRegistered: true }
let widgetStateListener: ((state: QuotaWidgetState) => void) | null = null
const widgetCalls: string[] = []
let openUsageCalls = 0
// getState 门控：模拟真实主进程 IPC 往返延迟（openRef 初始竞态回归用）
let getStateGate: { release: (state: QuotaWidgetState) => void } | null = null
// setPinned 挂起队列：模拟异步 IPC 往返，覆盖快速双击置顶按钮时序
let holdSetPinnedFlag = false
const pendingSetPinned: Array<{ pinned: boolean; resolve: (state: QuotaWidgetState) => void }> = []

api.quotaWidget = {
  getState: async () => {
    if (getStateGate) {
      return new Promise<QuotaWidgetState>((resolve) => { getStateGate!.release = resolve })
    }
    return widgetState
  },
  open: async () => { widgetCalls.push('open'); widgetState = { ...widgetState, open: true }; widgetStateListener?.(widgetState); return widgetState },
  close: async () => { widgetCalls.push('close'); widgetState = { ...widgetState, open: false }; widgetStateListener?.(widgetState); return widgetState },
  toggle: async () => (widgetState.open ? api.quotaWidget!.close() : api.quotaWidget!.open()),
  setPinned: async (pinned) => {
    widgetCalls.push(`setPinned:${pinned}`)
    if (holdSetPinnedFlag) {
      return new Promise<QuotaWidgetState>((resolve) => {
        pendingSetPinned.push({ pinned, resolve })
      })
    }
    widgetState = { ...widgetState, pinned }
    widgetStateListener?.(widgetState)
    return widgetState
  },
  openUsageView: async () => { openUsageCalls++; widgetCalls.push('openUsageView') },
  onState: (cb) => { widgetStateListener = cb; return () => { widgetStateListener = null } }
}

let appNavigateListener: ((view: string) => void) | null = null
api.onNavigate = (cb) => { appNavigateListener = cb; return () => { appNavigateListener = null } }

/* ------------------------------------------------------------ openPath（awaiting_code 授权链接 → shell.openExternal） */

const openPathCalls: string[] = []
api.openPath = async (target: string) => { openPathCalls.push(target) }

/* ------------------------------------------------------------ settings */

let settingsValue: AppSettings = { ...DEFAULT_SETTINGS, theme: 'dark', uiFontSize: 14 }
const settingsListeners = new Set<(settings: AppSettings) => void>()
api.settings.get = async () => settingsValue
api.settings.set = async (patch) => {
  settingsValue = { ...settingsValue, ...patch }
  for (const listener of settingsListeners) listener(settingsValue)
  return settingsValue
}
api.settings.onUpdated = (listener) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener) } }

/* ------------------------------------------------------------ analytics（App 导航用量页时的空汇总兜底） */

const zeroAggregate = { runs: 0, completed: 0, failed: 0, cancelled: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0, tasksWithTokens: 0, tasksWithCost: 0 }
api.analytics.summary = async () => ({
  since: undefined,
  until: Date.now(),
  generatedAt: Date.now(),
  totals: { ...zeroAggregate },
  byBackend: [],
  byAgent: [],
  byDay: [],
  errors: []
})

/* ------------------------------------------------------------ 脚本化控制面 */

export function getQuotaWidgetBridge() {
  return {
    seedAccounts(list: SubscriptionAccountView[]) { accounts = list },
    seedThreshold(value: number) { threshold = value },
    /** 预置三档剩余预警档位（快照拷贝，避免用例间串味） */
    seedAlertTiers(tiers: QuotaAlertTiers) { alertTiers = { tier1: { ...tiers.tier1 }, tier2: { ...tiers.tier2 }, tier3: { ...tiers.tier3 } } },
    /** 模拟主进程 subscriptions:updated 广播（alerts 恒空：桌面通知由主窗真实逻辑触发，这里断言零通知） */
    broadcastSubscriptions() { subscriptionsUpdated?.({ accounts, threshold, alertTiers, alerts: [] }) },
    scriptRefresh(items: Array<{ error?: string }>) { refreshScript = [...refreshScript, ...items] },
    scriptScan(items: Array<{ discoveredCount?: number; error?: string }>) { scanScript = [...scanScript, ...items] },
    setAgyStatus(status: AgyAccountStatus) { agyStatusValue = status; agyStatusListener?.(status) },
    scriptSwitchStart(items: Array<AgySwitchSessionView | Error | Promise<AgySwitchSessionView>>) { switchStartScript = [...switchStartScript, ...items] },
    scriptSwitchSubmit(items: Array<AgySwitchSessionView | Error | Promise<AgySwitchSessionView>>) { switchSubmitScript = [...switchSubmitScript, ...items] },
    /** 模拟主进程 quota-widget:state 广播（如托盘/快捷键开关小窗） */
    broadcastWidgetState(patch: Partial<QuotaWidgetState>) { widgetState = { ...widgetState, ...patch }; widgetStateListener?.(widgetState) },
    /** 挂起 getState：小窗装载后 IPC 迟迟不返回（openRef 初始竞态回归） */
    holdGetState() { getStateGate = { release: () => {} } },
    /** 放行被挂起的 getState（可注入旧快照验证迟到响应不覆盖新态，缺省以当前 widgetState 兜底） */
    releaseGetState(snapshot?: QuotaWidgetState) {
      const gate = getStateGate
      getStateGate = null
      gate?.release(snapshot ?? widgetState)
    },
    /** 挂起 setPinned：每次调用入队等待手动按序放行（快速双击回归） */
    holdSetPinned(on = true) { holdSetPinnedFlag = on },
    /** 放行队首挂起的 setPinned（模拟主进程先广播再返回） */
    releaseNextSetPinned() {
      const next = pendingSetPinned.shift()
      if (!next) return false
      widgetState = { ...widgetState, pinned: next.pinned }
      widgetStateListener?.(widgetState)
      next.resolve(widgetState)
      return true
    },
    /** 预设 widgetState（不广播；用于模拟持久化 pinned=false 冷启动） */
    seedWidgetState(patch: Partial<QuotaWidgetState>) { widgetState = { ...widgetState, ...patch } },
    /** 模拟主进程 app:navigate 广播（小窗「查看完整用量」） */
    emitAppNavigate(view: string) { appNavigateListener?.(view) },
    calls: {
      get refreshCalls() { return refreshCalls },
      get scanCalls() { return scanCalls },
      get alertTiersSaveCalls() { return alertTiersSaveCalls },
      get switchStartCalls() { return switchStartCalls },
      get switchSubmitCalls() { return switchSubmitCalls },
      get switchCancelCalls() { return switchCancelCalls },
      get widgetCalls() { return widgetCalls },
      get openUsageCalls() { return openUsageCalls },
      get openPathCalls() { return openPathCalls }
    },
    reset() {
      accounts = []
      threshold = 80
      alertTiers = cloneDefaultQuotaAlertTiers()
      alertTiersSaveCalls = []
      refreshCalls = []
      refreshScript = []
      scanCalls = 0
      scanScript = []
      switchStartCalls = []
      switchSubmitCalls = []
      switchCancelCalls = []
      switchStartScript = []
      switchSubmitScript = []
      openUsageCalls = 0
      widgetCalls.length = 0
      openPathCalls.length = 0
      getStateGate = null
      holdSetPinnedFlag = false
      pendingSetPinned.length = 0
      agyStatusValue = { installed: true, email: 'primary@antigravity.dev' }
      widgetState = { open: true, pinned: true, shortcut: 'Alt+Shift+Q', shortcutRegistered: true }
      settingsValue = { ...DEFAULT_SETTINGS, theme: 'dark', uiFontSize: 14 }
      document.documentElement.classList.remove('light')
    }
  }
}
