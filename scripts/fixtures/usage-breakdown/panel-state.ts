/**
 * 订阅面板冒烟夹具（scripts/smoke-ui-usage-breakdown.mjs 专用）：
 * 手工构造 SubscriptionMonitorState 的完整形状（全部回调为空实现），
 * 以及带 QuotaWindow.trend 的 claude 账号/窗口种子，驱动真实 <SubscriptionPanel />。
 */
import { cloneDefaultQuotaAlertTiers } from '../../../src/shared/subscriptions'
import type {
  QuotaAlertTiers,
  QuotaWindow,
  SubscriptionAccountView,
  SubscriptionProvider
} from '../../../src/shared/subscriptions'

const noop = () => {}
const noopAsync = async () => {}

/** 配额窗口种子：默认 82% 已用 / 18% 剩余；resetAt / trend 等由用例显式覆盖 */
export function makeQuotaWindow(overrides: Partial<QuotaWindow> = {}): QuotaWindow {
  return {
    id: 'claude-5h',
    label: '5 小时',
    usedPercent: 82,
    remainingPercent: 18,
    ...overrides
  }
}

export function makeAccount(overrides: Partial<SubscriptionAccountView> & { windows?: QuotaWindow[] } = {}): SubscriptionAccountView {
  const { windows, ...rest } = overrides
  return {
    id: 'acc-claude-1',
    provider: 'claude',
    source: 'oauth',
    label: 'Claude (work)',
    status: 'ok',
    lastCheckedAt: rest.lastCheckedAt ?? 0,
    quota: {
      checkedAt: rest.lastCheckedAt ?? 0,
      windows: windows ?? [makeQuotaWindow()]
    },
    ...rest
  } as SubscriptionAccountView
}

/** 完整 SubscriptionMonitorState 形状（tab=quotas、账号已加载）；用例只需覆盖个别字段 */
export function makeMonitorState(accounts: SubscriptionAccountView[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    available: true,
    tab: 'quotas',
    setTab: noop,
    accounts,
    accountsLoaded: true,
    accountsError: null,
    alertTiers: cloneDefaultQuotaAlertTiers() as QuotaAlertTiers,
    setAlertTiers: noop,
    presets: [],
    presetsLoaded: false,
    presetsError: null,
    retryLoad: noopAsync,
    probes: {},
    busyRefresh: false,
    busyScan: false,
    busyAccountId: null,
    busyProbeId: null,
    authModalOpen: false,
    openAuthModal: noop,
    closeAuthModal: noop,
    authModalTab: 'oauth',
    setAuthModalTab: noop,
    oauthSession: null,
    oauthPending: false,
    oauthSubmitting: false,
    oauthCodeInput: '',
    setOauthCodeInput: noop,
    oauthError: null,
    startOAuth: noopAsync,
    submitOAuthCode: noopAsync,
    importAuthFile: noopAsync,
    manualProvider: 'claude' as SubscriptionProvider,
    setManualProvider: noop,
    manualLabel: '',
    setManualLabel: noop,
    manualToken: '',
    setManualToken: noop,
    manualRegion: 'cn' as const,
    setManualRegion: noop,
    manualAccountId: '',
    setManualAccountId: noop,
    manualSubmitting: false,
    addManualToken: noopAsync,
    agyAvailable: false,
    agyStatus: null,
    agyRefreshing: false,
    agySubmitting: false,
    agySwitching: false,
    refreshAgyStatus: noopAsync,
    requestAgySwitch: noop,
    retryAgySwitch: noopAsync,
    submitAgyCode: noopAsync,
    closeAgySwitch: noop,
    agyModalOpen: false,
    agySession: null,
    agyCodeInput: '',
    setAgyCodeInput: noop,
    scanLocal: noopAsync,
    refreshQuota: noopAsync,
    removeAccount: noopAsync,
    probePreset: noopAsync,
    probeAllPresets: noopAsync,
    editingPreset: null,
    setEditingPreset: noop,
    openNewPreset: noopAsync,
    savePreset: noopAsync,
    deletePreset: noopAsync,
    ...overrides
  }
}
