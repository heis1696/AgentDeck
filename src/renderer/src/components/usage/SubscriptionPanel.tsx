import { QuotaMatrix, usesQuotaMatrix } from './QuotaMatrix'
import { SubscriptionOverview } from './SubscriptionOverview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AlertTriangle, ArrowLeftRight, Bell, CheckCircle2, ChevronDown, ChevronsDownUp, ChevronsUpDown, Clock, Edit3, FolderSearch, KeyRound, Link2, LoaderCircle, Plus, RefreshCw, ShieldCheck, Trash2, Upload, UserPlus, Wifi, X } from 'lucide-react'
import { bridge, fmtTime, type ApiPresetInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { QUOTA_ALERT_LEVELS, accountNeedsUrgentAttention, cloneDefaultQuotaAlertTiers, normalizeQuotaAlertTiers } from '../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, OAuthStartResult, PresetProbeResult, QuotaAlertLevel, QuotaAlertTiers, SubscriptionAccountView, SubscriptionProvider } from '../../../../shared/subscriptions'
import {
  API_KEY_PROVIDERS,
  PROVIDER_META,
  PROVIDER_ORDER,
  SOURCE_LABELS,
  agySessionActive,
  formatAccountHeading,
  formatAgyStatusLine,
  formatQuotaPercentText,
  groupAccountsByProvider,
  loadCollapsedProviders,
  maskSecret,
  saveCollapsedProviders,
  summarizeProviderGroup
} from './subscriptionMeta'
import {
  ProviderIconBadge,
  ResetText,
  computeQuotaWindowView,
  resolveAccountStatusView
} from './subscriptionVisuals'

export interface SubscriptionMonitorState {
  available: boolean
  tab: 'quotas' | 'presets'
  setTab: (tab: 'quotas' | 'presets') => void
  accounts: SubscriptionAccountView[]
  accountsLoaded: boolean
  accountsError: string | null
  /** 三档剩余预警档位（工具栏「余量预警」胶囊与分组摘要/卡片告急判定共用同一份） */
  alertTiers: QuotaAlertTiers
  /** 保存三档预警：主进程校验落盘后回传权威值，成功给轻提示 */
  setAlertTiers: (tiers: QuotaAlertTiers) => void
  presets: ApiPresetInfo[]
  presetsLoaded: boolean
  presetsError: string | null
  retryLoad: () => Promise<void>
  probes: Record<string, PresetProbeResult>
  busyRefresh: boolean
  busyScan: boolean
  busyAccountId: string | null
  busyProbeId: string | null
  authModalOpen: boolean
  openAuthModal: (defaultTab?: 'oauth' | 'manual') => void
  closeAuthModal: () => void
  authModalTab: 'oauth' | 'manual'
  setAuthModalTab: (tab: 'oauth' | 'manual') => void
  oauthSession: OAuthStartResult | null
  oauthPending: boolean
  oauthSubmitting: boolean
  oauthCodeInput: string
  setOauthCodeInput: (v: string) => void
  oauthError: string | null
  startOAuth: (provider: 'claude' | 'codex' | 'antigravity') => Promise<void>
  submitOAuthCode: () => Promise<void>
  importAuthFile: () => Promise<void>
  manualProvider: SubscriptionProvider
  setManualProvider: (p: SubscriptionProvider) => void
  manualLabel: string
  setManualLabel: (v: string) => void
  manualToken: string
  setManualToken: (v: string) => void
  manualRegion: 'cn' | 'intl'
  setManualRegion: (region: 'cn' | 'intl') => void
  manualAccountId: string
  setManualAccountId: (v: string) => void
  manualSubmitting: boolean
  addManualToken: () => Promise<void>
  /** agy CLI 账号快捷切换（手动切号：状态小块在 SubscriptionPanel，切换弹窗在 SubscriptionModals） */
  agyAvailable: boolean
  agyStatus: AgyAccountStatus | null
  /** 当前账号查询在途（刷新按钮转圈用） */
  agyRefreshing: boolean
  /** 切换请求在途（switchStart / switchSubmit），提交按钮 disabled 用 */
  agySubmitting: boolean
  /** 切换进行中（preparing/awaiting_code/exchanging 或请求在途），期间所有切换按钮 disabled */
  agySwitching: boolean
  refreshAgyStatus: () => Promise<void>
  /** 带确认文案的切换入口：确认后才开始切换 */
  requestAgySwitch: (targetEmail?: string) => void
  /** 失败后重试：按上次会话的目标邮箱重新 switchStart */
  retryAgySwitch: () => Promise<void>
  submitAgyCode: () => Promise<void>
  /** 关闭弹窗；会话仍在进行中时先调 switchCancel */
  closeAgySwitch: () => void
  agyModalOpen: boolean
  agySession: AgySwitchSessionView | null
  agyCodeInput: string
  setAgyCodeInput: (v: string) => void
  scanLocal: () => Promise<void>
  refreshQuota: (accountId?: string) => Promise<void>
  removeAccount: (account: SubscriptionAccountView) => Promise<void>
  probePreset: (presetId: string) => Promise<void>
  probeAllPresets: () => Promise<void>
  editingPreset: ApiPresetInfo | null
  setEditingPreset: (preset: ApiPresetInfo | null) => void
  openNewPreset: () => Promise<void>
  savePreset: () => Promise<void>
  deletePreset: (preset: ApiPresetInfo) => Promise<void>
}

export function useSubscriptionMonitor(): SubscriptionMonitorState {
  const api = bridge.subscriptions
  const [tab, setTab] = useState<'quotas' | 'presets'>('quotas')
  const [accounts, setAccounts] = useState<SubscriptionAccountView[]>([])
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [alertTiers, setAlertTiersState] = useState<QuotaAlertTiers>(() => cloneDefaultQuotaAlertTiers())
  const [presets, setPresets] = useState<ApiPresetInfo[]>([])
  const [presetsLoaded, setPresetsLoaded] = useState(false)
  const [presetsError, setPresetsError] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, PresetProbeResult>>({})
  const reloadSeq = useRef(0)
  const [busyRefresh, setBusyRefresh] = useState(false)
  const [busyScan, setBusyScan] = useState(false)
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null)
  const [busyProbeId, setBusyProbeId] = useState<string | null>(null)

  const [authModalOpen, setAuthModalOpen] = useState(false)
  const [authModalTab, setAuthModalTab] = useState<'oauth' | 'manual'>('oauth')
  const [oauthSession, setOauthSession] = useState<OAuthStartResult | null>(null)
  const [oauthPending, setOauthPending] = useState(false)
  const [oauthSubmitting, setOauthSubmitting] = useState(false)
  const [oauthCodeInput, setOauthCodeInput] = useState('')
  const [oauthError, setOauthError] = useState<string | null>(null)

  const [manualProvider, setManualProvider] = useState<SubscriptionProvider>('kimi')
  const [manualLabel, setManualLabel] = useState('')
  const [manualToken, setManualToken] = useState('')
  const [manualAccountId, setManualAccountId] = useState('')
  const [manualRegion, setManualRegion] = useState<'cn' | 'intl'>('cn')
  const [manualSubmitting, setManualSubmitting] = useState(false)
  const [editingPreset, setEditingPreset] = useState<ApiPresetInfo | null>(null)

  // agy CLI 账号快捷切换：只读状态快照 + 手动切换会话（不做自动轮换，只能由用户点击触发）
  const agyApi = bridge.agyAccount
  const [agyStatus, setAgyStatus] = useState<AgyAccountStatus | null>(null)
  const [agyRefreshing, setAgyRefreshing] = useState(false)
  const [agyModalOpen, setAgyModalOpen] = useState(false)
  const [agySession, setAgySession] = useState<AgySwitchSessionView | null>(null)
  const [agyCodeInput, setAgyCodeInput] = useState('')
  const [agySubmitting, setAgySubmitting] = useState(false)
  // 弹窗开关的同步镜像：start/submit 在途时用户可能关掉弹窗，回调里据此放弃 setState 并取消会话
  const agyModalOpenRef = useRef(false)
  // 卸载防孤儿：切走视图/卸载组件时若切号会话仍在进行，自动通知主进程取消（kill 登录进程），
  // 对齐 QuotaWidgetApp 的防孤儿清理（否则 agy login --no-browser 会挂到 10 分钟闲置超时才被回收）
  const agySessionRef = useRef<AgySwitchSessionView | null>(null)
  agySessionRef.current = agySession
  useEffect(() => () => {
    const session = agySessionRef.current
    if (session?.sessionId && agySessionActive(session)) {
      void bridge.agyAccount?.switchCancel(session.sessionId).catch(() => {})
    }
  }, [])

  const reload = useCallback(async () => {
    if (!api) return
    const seq = ++reloadSeq.current
    const [accRes, presetRes] = await Promise.allSettled([api.list(), bridge.presets.list()])
    if (seq !== reloadSeq.current) return
    if (accRes.status === 'fulfilled') {
      setAccounts(accRes.value)
      setAccountsLoaded(true)
      setAccountsError(null)
    } else {
      setAccountsError(accRes.reason instanceof Error ? accRes.reason.message : String(accRes.reason))
    }
    if (presetRes.status === 'fulfilled') {
      setPresets(presetRes.value)
      setPresetsLoaded(true)
      setPresetsError(null)
    } else {
      setPresetsError(presetRes.reason instanceof Error ? presetRes.reason.message : String(presetRes.reason))
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    void reload()
    void api.getAlertTiers?.().then((tiers) => setAlertTiersState(normalizeQuotaAlertTiers(tiers))).catch(() => {})
    return api.onUpdated?.(({ accounts: next, alertTiers: tiers }) => {
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
      if (tiers) setAlertTiersState(normalizeQuotaAlertTiers(tiers))
    })
  }, [api, reload])
  // 保存三档预警：主进程校验落盘后回传权威值；成功轻提示，失败保留原值
  const setAlertTiers = (tiers: QuotaAlertTiers) => {
    if (!api?.setAlertTiers) {
      ui.toast.error('当前运行环境暂不支持保存预警档位，请重启应用')
      return
    }
    void api.setAlertTiers(tiers)
      .then((saved) => { setAlertTiersState(normalizeQuotaAlertTiers(saved)); ui.toast.success('余量预警档位已保存') })
      .catch(() => ui.toast.error('保存余量预警档位失败'))
  }

  // agy 当前账号：挂载时查一次 + 订阅主进程广播（agy-account:changed），卸载时解绑
  useEffect(() => {
    if (!agyApi) return
    void agyApi.status().then(setAgyStatus).catch(() => {})
    return agyApi.onStatus(setAgyStatus)
  }, [agyApi])

  const refreshAgyStatus = useCallback(async () => {
    if (!agyApi) return
    setAgyRefreshing(true)
    try {
      setAgyStatus(await agyApi.status())
    } catch {
      // 查询失败时保留上一次显示
    } finally {
      setAgyRefreshing(false)
    }
  }, [agyApi])

  // 轮询 loopback / pending OAuth 状态
  useEffect(() => {
    if (!api || !oauthPending || !oauthSession?.sessionId) return
    const sid = oauthSession.sessionId
    let active = true
    const timer = setInterval(async () => {
      try {
        const res = await api.oauthStatus(sid)
        if (!active) return
        if (res.status === 'completed') {
          setOauthPending(false)
          setOauthSession(null)
          setOauthCodeInput('')
          setOauthError(null)
          setAuthModalOpen(false)
          await reload()
          ui.toast.success(`已接入 ${res.account?.label ?? '订阅账号'}`)
        } else if (res.status === 'failed' || res.status === 'cancelled' || res.status === 'not_found') {
          setOauthPending(false)
          if (res.error) setOauthError(res.error)
        }
      } catch {}
    }, 1200)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [api, oauthPending, oauthSession?.sessionId, reload])

  const openAuthModal = (defaultTab: 'oauth' | 'manual' = 'oauth') => {
    setAuthModalTab(defaultTab)
    setOauthError(null)
    setAuthModalOpen(true)
  }

  const closeAuthModal = () => {
    if (api && oauthPending && oauthSession?.sessionId) {
      void api.cancelOAuth(oauthSession.sessionId).catch(() => {})
    }
    setOauthPending(false)
    setOauthSession(null)
    setOauthCodeInput('')
    setOauthError(null)
    setAuthModalOpen(false)
  }

  const startOAuth = async (provider: 'claude' | 'codex' | 'antigravity') => {
    if (!api) return
    setOauthError(null)
    setOauthSubmitting(true)
    try {
      if (oauthSession?.sessionId) await api.cancelOAuth(oauthSession.sessionId).catch(() => {})
      const res = await api.startOAuth(provider)
      if (!res.ok) {
        setOauthError(res.error ?? '发起 OAuth 登录失败')
        return
      }
      setOauthSession(res)
      setOauthCodeInput('')
      setOauthPending(true)
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err))
    } finally {
      setOauthSubmitting(false)
    }
  }

  const submitOAuthCode = async () => {
    if (!api || !oauthSession?.sessionId) return
    setOauthError(null)
    setOauthSubmitting(true)
    try {
      const res = await api.submitOAuthCallback(oauthSession.sessionId, oauthCodeInput)
      if (!res.ok) {
        setOauthError(res.error ?? '完成 OAuth 换取失败')
        return
      }
      setOauthPending(false)
      setOauthSession(null)
      setOauthCodeInput('')
      setAuthModalOpen(false)
      await reload()
      ui.toast.success(`已接入 ${res.account?.label ?? '订阅账号'}`)
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err))
    } finally {
      setOauthSubmitting(false)
    }
  }

  const importAuthFile = async () => {
    if (!api) return
    setOauthError(null)
    try {
      const res = await api.importAuthFile()
      if (!res.ok) {
        if (res.error && res.error !== '已取消导入') setOauthError(res.error)
        return
      }
      setAuthModalOpen(false)
      await reload()
      if (res.account) {
        ui.toast.success(`已导入 ${res.account.label}，正在获取配额`)
        const updated = await api.refreshQuota(res.account.id)
        setAccounts(updated)
        setAccountsLoaded(true)
        setAccountsError(null)
      }
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err))
    }
  }

  const addManualToken = async () => {
    if (!api) return
    setOauthError(null)
    setManualSubmitting(true)
    try {
      const res = await api.addManualToken({
        provider: manualProvider,
        label: manualLabel,
        token: manualToken,
        accountId: manualAccountId || undefined,
        region: manualProvider === 'glm' ? manualRegion : undefined
      })
      if (!res.ok) {
        setOauthError(res.error ?? '添加凭证失败')
        return
      }
      setManualLabel('')
      setManualToken('')
      setManualAccountId('')
      setAuthModalOpen(false)
      await reload()
      if (res.account) {
        ui.toast.success(`已添加 ${res.account.label}`)
        const updated = await api.refreshQuota(res.account.id)
        setAccounts(updated)
        setAccountsLoaded(true)
        setAccountsError(null)
      }
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err))
    } finally {
      setManualSubmitting(false)
    }
  }

  const scanLocal = async () => {
    if (!api) return
    setBusyScan(true)
    try {
      const res = await api.scanLocal()
      setAccounts(res.accounts)
      setAccountsLoaded(true)
      setAccountsError(null)
      ui.toast.success(res.discoveredCount ? `已扫描到 ${res.discoveredCount} 个本机 CLI / CLIProxyAPI 凭证` : '未发现新的本机 CLI 凭证')
      if (res.accounts.length > 0) {
        setBusyRefresh(true)
        const updated = await api.refreshQuota()
        setAccounts(updated)
      }
    } catch (err) {
      ui.toast.error(`扫描失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusyScan(false)
      setBusyRefresh(false)
    }
  }

  const refreshQuota = async (accountId?: string) => {
    if (!api) return
    if (accountId) setBusyAccountId(accountId)
    else setBusyRefresh(true)
    try {
      const next = await api.refreshQuota(accountId)
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
    } catch (err) {
      ui.toast.error(`配额查询失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (accountId) setBusyAccountId(null)
      else setBusyRefresh(false)
    }
  }

  const startAgySwitch = useCallback(async (targetEmail?: string) => {
    if (!agyApi) return
    agyModalOpenRef.current = true
    setAgyModalOpen(true)
    setAgySession(null)
    setAgyCodeInput('')
    setAgySubmitting(true)
    try {
      const res = await agyApi.switchStart(targetEmail)
      // 等待期间弹窗已被关掉：静默取消刚建好的会话，避免残留登录进程
      if (!agyModalOpenRef.current) {
        if (res.sessionId) void agyApi.switchCancel(res.sessionId).catch(() => {})
        return
      }
      setAgySession(res)
      // 已是该账号的短路 done 也走同一刷新：更新当前账号显示 + 触发一次订阅配额刷新
      if (res.state === 'done') {
        void refreshAgyStatus()
        void refreshQuota()
      }
    } catch (err) {
      // reject（如「有 agy 任务正在运行」）：转成 failed 会话视图展示，可重试
      if (!agyModalOpenRef.current) return
      setAgySession({ sessionId: '', state: 'failed', targetEmail: targetEmail ?? null, authUrl: null, email: null, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setAgySubmitting(false)
    }
  }, [agyApi, refreshAgyStatus, refreshQuota])

  const retryAgySwitch = useCallback(() => startAgySwitch(agySession?.targetEmail ?? undefined), [agySession?.targetEmail, startAgySwitch])

  const submitAgyCode = useCallback(async () => {
    const code = agyCodeInput.trim()
    if (!agyApi || !agySession?.sessionId || !code) return
    setAgySubmitting(true)
    try {
      const res = await agyApi.switchSubmit(agySession.sessionId, code)
      if (!agyModalOpenRef.current) {
        if (res.sessionId) void agyApi.switchCancel(res.sessionId).catch(() => {})
        return
      }
      setAgySession(res)
      setAgyCodeInput('')
      if (res.state === 'done') {
        void refreshAgyStatus()
        void refreshQuota()
      }
    } catch (err) {
      // 会话失效（如闲置 10 分钟被主进程自动取消）会 reject：转成 failed 视图，可重试而不卡在 exchanging
      if (!agyModalOpenRef.current) return
      const message = err instanceof Error ? err.message : String(err)
      setAgySession((prev) => prev
        ? { ...prev, state: 'failed', error: message }
        : { sessionId: '', state: 'failed', targetEmail: null, authUrl: null, email: null, error: message })
    } finally {
      setAgySubmitting(false)
    }
  }, [agyApi, agySession?.sessionId, agyCodeInput, refreshAgyStatus, refreshQuota])

  const closeAgySwitch = useCallback(() => {
    // 会话仍在进行中：先通知主进程取消（kill 登录进程），再清本地弹窗状态
    if (agyApi && agySession?.sessionId && agySessionActive(agySession)) {
      void agyApi.switchCancel(agySession.sessionId).catch(() => {})
    }
    agyModalOpenRef.current = false
    setAgyModalOpen(false)
    setAgySession(null)
    setAgyCodeInput('')
  }, [agyApi, agySession])

  const requestAgySwitch = useCallback((targetEmail?: string) => {
    const current = agyStatus?.email ?? '（未登录）'
    void ui.confirm({
      title: '切换 agy CLI 账号？',
      body: `将退出当前账号 ${current}，并用系统浏览器打开 Google 授权页。请在授权后把页面显示的授权码粘贴回来。若 agy 任务正在运行请先等待其结束。`,
      confirmText: '继续切换',
      cancelText: '取消'
    }).then((ok) => {
      if (ok) void startAgySwitch(targetEmail)
    })
  }, [agyStatus?.email, startAgySwitch])

  const removeAccount = async (account: SubscriptionAccountView) => {
    if (!api) return
    const ok = await ui.confirm({
      title: `移除「${account.label}」？`,
      body: account.source === 'local-cli' || account.source === 'cliproxy'
        ? '只从监控列表隐藏，不会删除本机原凭证文件；点「扫描本机」可恢复显示。'
        : '将移除本地保存的该订阅凭证。',
      confirmText: '移除',
      danger: true
    })
    if (!ok) return
    await api.remove(account.id)
    await reload()
  }

  const probePreset = async (presetId: string) => {
    if (!api) return
    setBusyProbeId(presetId)
    try {
      const result = await api.probePreset(presetId)
      setProbes((prev) => ({ ...prev, [presetId]: result }))
    } catch (err) {
      ui.toast.error(`探测失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusyProbeId(null)
    }
  }

  const probeAllPresets = async () => {
    if (!api || !presets.length) return
    setBusyRefresh(true)
    try {
      const entries = await Promise.all(
        presets.map(async (p) => [p.id, await api.probePreset(p.id)] as const)
      )
      setProbes((prev) => ({ ...prev, ...Object.fromEntries(entries) }))
    } finally {
      setBusyRefresh(false)
    }
  }

  const openNewPreset = async () => {
    const id = await bridge.presets.newId()
    setEditingPreset({ id, name: '', baseURL: '', apiKey: '', protocol: 'openai', createdAt: Date.now() })
  }

  const savePreset = async () => {
    if (!editingPreset) return
    const exists = presets.some((p) => p.id === editingPreset.id)
    const nextList = exists
      ? presets.map((p) => (p.id === editingPreset.id ? editingPreset : p))
      : [...presets, editingPreset]
    const saved = await bridge.presets.save(nextList)
    setPresets(saved)
    setPresetsLoaded(true)
    setPresetsError(null)
    setEditingPreset(null)
    ui.toast.success('API 预设已保存')
  }

  const deletePreset = async (preset: ApiPresetInfo) => {
    const ok = await ui.confirm({
      title: `删除预设「${preset.name}」？`,
      body: '已绑定该预设的 Agent 会失去连接覆盖；此操作不影响历史用量统计。',
      confirmText: '删除',
      danger: true
    })
    if (!ok) return
    const saved = await bridge.presets.save(presets.filter((p) => p.id !== preset.id))
    setPresets(saved)
    setPresetsLoaded(true)
    setPresetsError(null)
  }

  const agySwitching = agySubmitting || agySessionActive(agySession)

  return {
    alertTiers, setAlertTiers,
    available: !!api,
    tab, setTab,
    accounts, accountsLoaded, accountsError,
    presets, presetsLoaded, presetsError,
    retryLoad: reload,
    probes,
    busyRefresh, busyScan, busyAccountId, busyProbeId,
    authModalOpen, openAuthModal, closeAuthModal,
    authModalTab, setAuthModalTab,
    oauthSession, oauthPending, oauthSubmitting,
    oauthCodeInput, setOauthCodeInput, oauthError,
    startOAuth, submitOAuthCode, importAuthFile,
    manualProvider, setManualProvider,
    manualLabel, setManualLabel,
    manualToken, setManualToken,
    manualAccountId, setManualAccountId, manualRegion, setManualRegion,
    manualSubmitting, addManualToken,
    agyAvailable: !!agyApi,
    agyStatus, agyRefreshing, agySubmitting, agySwitching,
    refreshAgyStatus, requestAgySwitch, retryAgySwitch, submitAgyCode, closeAgySwitch,
    agyModalOpen, agySession, agyCodeInput, setAgyCodeInput,
    scanLocal, refreshQuota, removeAccount,
    probePreset, probeAllPresets,
    editingPreset, setEditingPreset, openNewPreset, savePreset, deletePreset
  }
}

/** 三档预警的展示名与语义标签（胶囊 / Popover / 刻度线 title 共用） */
const TIER_NAMES: Record<QuotaAlertLevel, string> = { tier1: '第一档', tier2: '第二档', tier3: '第三档' }
const TIER_TAGS: Record<QuotaAlertLevel, string> = { tier1: '提醒', tier2: '偏低', tier3: '告急' }

interface AlertTierDraft { enabled: boolean; text: string }
type AlertTiersDraft = Record<QuotaAlertLevel, AlertTierDraft>

function draftFromTiers(tiers: QuotaAlertTiers): AlertTiersDraft {
  return {
    tier1: { enabled: tiers.tier1.enabled, text: String(tiers.tier1.remainingPercent) },
    tier2: { enabled: tiers.tier2.enabled, text: String(tiers.tier2.remainingPercent) },
    tier3: { enabled: tiers.tier3.enabled, text: String(tiers.tier3.remainingPercent) }
  }
}

function draftToTiers(draft: AlertTiersDraft): QuotaAlertTiers {
  return {
    tier1: { enabled: draft.tier1.enabled, remainingPercent: Number(draft.tier1.text) },
    tier2: { enabled: draft.tier2.enabled, remainingPercent: Number(draft.tier2.text) },
    tier3: { enabled: draft.tier3.enabled, remainingPercent: Number(draft.tier3.text) }
  }
}

/** 草稿校验：三档都要 1–99 的纯数字整数（严格拦下 "50.0" / "1e1" 等 Number() 误放行写法）且严格递减（一档 > 二档 > 三档）；合法返回 null */
function validateAlertTiersDraft(draft: AlertTiersDraft): string | null {
  const values = QUOTA_ALERT_LEVELS.map((level) => ({ level, text: draft[level].text.trim(), value: Number(draft[level].text) }))
  for (const { level, text, value } of values) {
    if (!/^\d+$/.test(text) || value < 1 || value > 99) return `${TIER_NAMES[level]}阈值需为 1–99 的整数`
  }
  if (!(values[0].value > values[1].value && values[1].value > values[2].value)) {
    return '三档阈值需严格递减：一档 > 二档 > 三档'
  }
  return null
}

/**
 * 工具栏「余量预警」三档设置：触发胶囊常驻展示三档概览，点击展开 Popover 配置。
 * 每档可独立开关并自定义 1–99 剩余阈值（严格递减）；通知本身由主窗 App.tsx
 * 统一分级发送（系统桌面通知 + info / warn / error Toast），这里只负责配置。
 */
export function AlertTiersControl({ tiers, onSave }: { tiers: QuotaAlertTiers; onSave: (tiers: QuotaAlertTiers) => void }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<AlertTiersDraft>(() => draftFromTiers(tiers))
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => setOpen(false),
    kind: 'popover',
    name: 'subscription-alert-tiers',
    closeOnOutside: true,
    layerRef: wrapRef,
    restoreFocusRef: triggerRef
  })

  const patchDraft = (level: QuotaAlertLevel, patch: Partial<AlertTierDraft>) => {
    setDraft((prev) => ({ ...prev, [level]: { ...prev[level], ...patch } }))
  }
  const openPopover = () => {
    setDraft(draftFromTiers(tiers))
    setOpen(true)
  }
  const error = validateAlertTiersDraft(draft)
  const applyDraft = () => {
    if (validateAlertTiersDraft(draft)) return
    onSave(draftToTiers(draft))
    setOpen(false)
  }
  const anyEnabled = tiers.tier1.enabled || tiers.tier2.enabled || tiers.tier3.enabled

  return (
    <div className="us-tier-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`us-tier-trigger${open ? ' is-open' : ''}`}
        data-alert-tiers-trigger
        aria-expanded={open}
        aria-label="余量预警档位设置"
        title="余量预警：剩余电量触达已启用档位阈值时发送分级通知"
        onClick={() => { if (open) setOpen(false); else openPopover() }}
      >
        <Bell size={12} className="us-tier-icon" aria-hidden="true" />
        <span className="us-tier-trigger-label">余量预警</span>
        <span className="us-tier-pills">
          {anyEnabled ? QUOTA_ALERT_LEVELS.map((level) => (
            <span key={level} className={`us-tier-pill${tiers[level].enabled ? '' : ' is-off'}`}>
              <i className={`us-tier-dot is-${level}`} aria-hidden="true" />
              {tiers[level].remainingPercent}%
            </span>
          )) : <span className="us-tier-pill is-off">已关闭</span>}
        </span>
      </button>
      {open && (
        <div className="us-tier-popover" data-alert-tiers-popover>
          <div className="us-tier-pop-head">
            <strong>三档剩余预警</strong>
            <button type="button" className="btn btn-sm" onClick={() => setDraft(draftFromTiers(cloneDefaultQuotaAlertTiers()))}>恢复默认</button>
          </div>
          <p className="us-tier-pop-desc">剩余电量触达已启用档位的阈值时，发送系统桌面通知与应用内提醒（提醒 / 偏低 / 告急 三级递进）。</p>
          <div className="us-tier-rows">
            {QUOTA_ALERT_LEVELS.map((level) => (
              <div key={level} className={`us-tier-row${draft[level].enabled ? '' : ' is-off'}`}>
                <input
                  type="checkbox"
                  checked={draft[level].enabled}
                  aria-label={`启用${TIER_NAMES[level]}预警`}
                  onChange={(e) => patchDraft(level, { enabled: e.currentTarget.checked })}
                />
                <span className="us-tier-name">
                  {TIER_NAMES[level]}
                  <span className={`us-tier-tag is-${level}`}>{TIER_TAGS[level]}</span>
                </span>
                <span className="us-tier-input-wrap">
                  剩余 ≤
                  <input
                    className="us-tier-input"
                    type="number"
                    min={1}
                    max={99}
                    value={draft[level].text}
                    aria-label={`${TIER_NAMES[level]}剩余阈值`}
                    onChange={(e) => patchDraft(level, { text: e.currentTarget.value })}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyDraft() } }}
                  />
                  %
                </span>
              </div>
            ))}
          </div>
          {error ? <p className="us-tier-pop-error" role="alert">{error}</p> : null}
          <div className="us-tier-pop-foot">
            <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>取消</button>
            <button type="button" className="btn btn-sm primary" disabled={!!error} onClick={applyDraft}>保存</button>
          </div>
        </div>
      )}
    </div>
  )
}

export function SubscriptionPanel({ state, extraActions, standalone = false }: { state: SubscriptionMonitorState; extraActions?: ReactNode; standalone?: boolean }) {
  const [collapsedProviders, setCollapsedProviders] = useState<Set<SubscriptionProvider>>(() => loadCollapsedProviders())
  const { tab, setTab, accounts, presets, probes } = state
  const groups = useMemo(() => groupAccountsByProvider(accounts), [accounts])
  const listRef = useRef<HTMLDivElement>(null)

  if (!state.available) return null

  const toggleProvider = (provider: SubscriptionProvider) => {
    setCollapsedProviders((prev) => {
      const next = new Set(prev)
      if (next.has(provider)) next.delete(provider)
      else next.add(provider)
      saveCollapsedProviders(next)
      return next
    })
  }

  /** 总览点选：先展开目标分组，再滚动到位 */
  const revealProvider = (provider: SubscriptionProvider) => {
    if (collapsedProviders.has(provider)) toggleProvider(provider)
    requestAnimationFrame(() => {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      listRef.current?.querySelector(`[data-provider="${provider}"]`)?.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
    })
  }

  const allCollapsed = groups.length > 0 && groups.every((group) => collapsedProviders.has(group.provider))
  const toggleAllProviders = () => {
    setCollapsedProviders((prev) => {
      const next = new Set(prev)
      if (allCollapsed) {
        for (const group of groups) next.delete(group.provider)
      } else {
        for (const group of groups) next.add(group.provider)
      }
      saveCollapsedProviders(next)
      return next
    })
  }

  // agy 状态点：检测中琥珀 / 已登录翠绿 / 未安装未登录中性灰
  const agyDotTone = !state.agyStatus
    ? 'is-pending'
    : state.agyStatus.installed && state.agyStatus.email ? 'is-on' : 'is-off'
  const agyOnline = !!state.agyStatus?.installed && !!state.agyStatus.email

  const renderAgyCliControl = () => (
    <div className="us-agy-info" data-agy-account>
      <span className={`us-agy-dot ${agyDotTone}`} aria-hidden />
      <span className="us-agy-label">agy CLI</span>
      <span className={`us-agy-email${agyOnline ? '' : ' is-off'}`} title={formatAgyStatusLine(state.agyStatus)}>
        {formatAgyStatusLine(state.agyStatus)}
      </span>
      <button
        type="button"
        className="icon-btn"
        title="刷新当前账号"
        aria-label="刷新 agy 当前账号"
        disabled={state.agyRefreshing || state.agySwitching}
        onClick={() => void state.refreshAgyStatus()}
      >
        <RefreshCw size={12} className={state.agyRefreshing ? 'spin' : ''} />
      </button>
      <button
        type="button"
        className="btn btn-sm us-agy-switch"
        disabled={state.agySwitching}
        onClick={() => state.requestAgySwitch()}
      >
        <UserPlus size={12} /> 登录其他账号
      </button>
    </div>
  )

  /** 可扩展的服务商 CLI 控制槽：当前承载 agy CLI，后续 Claude / Codex CLI 切号直接按 provider 接入 */
  const renderProviderCliSlot = (provider: SubscriptionProvider): ReactNode => {
    if (provider === 'antigravity' && state.agyAvailable) return renderAgyCliControl()
    return null
  }

  const hasAntigravityGroup = groups.some((group) => group.provider === 'antigravity')

  const quotaActionButtons = (
    <>
      {extraActions}
      <button type="button" className="btn btn-sm" onClick={() => void state.scanLocal()} disabled={state.busyScan || state.busyRefresh}>
        <FolderSearch size={13} className={state.busyScan ? 'spin' : ''} /> 扫描本机
      </button>
      <button type="button" className="btn btn-sm" onClick={() => void state.refreshQuota()} disabled={state.busyRefresh || accounts.length === 0}>
        <RefreshCw size={13} className={state.busyRefresh ? 'spin' : ''} /> 刷新配额
      </button>
      <button type="button" className="btn btn-sm primary" onClick={() => state.openAuthModal('oauth')}>
        <Plus size={13} /> OAuth 登录 / 导入
      </button>
    </>
  )

  const presetActionButtons = (
    <>
      {extraActions}
      <button type="button" className="btn btn-sm" onClick={() => void state.probeAllPresets()} disabled={state.busyRefresh || presets.length === 0}>
        <Wifi size={13} className={state.busyRefresh ? 'spin' : ''} /> 全部探测
      </button>
      <button type="button" className="btn btn-sm primary" onClick={() => void state.openNewPreset()}>
        <Plus size={13} /> 新建预设
      </button>
    </>
  )

  return (
    <section className={standalone ? 'us-sub is-standalone' : 'us-panel us-sub'} data-subscription-panel>
      {!standalone ? (
        <div className="us-sub-head">
          <div className="us-sub-title">
            <span className="us-sub-badge" aria-hidden><ShieldCheck size={14} /></span>
            <h3>订阅与 API 配额</h3>
            <div className="us-sub-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'quotas'}
                className={tab === 'quotas' ? 'active' : ''}
                onClick={() => setTab('quotas')}
              >
                订阅账号 ({accounts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'presets'}
                className={tab === 'presets' ? 'active' : ''}
                onClick={() => setTab('presets')}
              >
                API 预设 ({presets.length})
              </button>
            </div>
          </div>
          <div className="us-sub-actions">
            {tab === 'quotas' ? quotaActionButtons : presetActionButtons}
          </div>
        </div>
      ) : null}

      {tab === 'quotas' ? (
        <div className="us-sub-toolbar">
          <div className="us-sub-toolbar-left">
            <AlertTiersControl tiers={state.alertTiers} onSave={state.setAlertTiers} />
            {groups.length >= 2 ? (
              <button
                type="button"
                className="btn btn-sm us-pg-toggle-all"
                data-toggle-all-providers
                onClick={toggleAllProviders}
              >
                {allCollapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
                {allCollapsed ? '全部展开' : '全部收起'}
              </button>
            ) : null}
          </div>
          {standalone ? (
            <div className="us-sub-actions">{quotaActionButtons}</div>
          ) : null}
        </div>
      ) : standalone ? (
        <div className="us-sub-toolbar">
          <span className="us-sub-toolbar-hint">
            {state.presetsLoaded ? `共 ${presets.length} 个 API 预设 · 与「Agent 管理」共用同一份配置` : '正在读取 API 预设 · 与「Agent 管理」共用同一份配置'}
          </span>
          <div className="us-sub-actions">{presetActionButtons}</div>
        </div>
      ) : null}

      {tab === 'quotas' && state.agyAvailable && !hasAntigravityGroup ? (
        <div className="us-agy-standalone">{renderAgyCliControl()}</div>
      ) : null}

      {tab === 'quotas' && state.accountsLoaded && state.accountsError ? (
        <div className="us-sub-load-warn" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>刷新订阅列表失败：{state.accountsError}（当前保留上次读数）</span>
          <button type="button" className="btn btn-sm" onClick={() => void state.retryLoad()}>重试</button>
        </div>
      ) : null}

      {tab === 'quotas' ? (
        !state.accountsLoaded && state.accountsError ? (
          <div className="us-sub-empty is-error" role="alert">
            <AlertTriangle size={20} />
            <div className="us-sub-empty-copy">
              <strong>订阅账号读取失败</strong>
              <span>{state.accountsError}</span>
            </div>
            <div className="us-sub-empty-btns">
              <button type="button" className="btn btn-sm" onClick={() => void state.retryLoad()}>
                <RefreshCw size={13} /> 重试
              </button>
            </div>
          </div>
        ) : !state.accountsLoaded ? (
          <div className="us-sub-empty is-loading" role="status">
            <LoaderCircle size={18} className="spin" />
            <div className="us-sub-empty-copy">
              <strong>正在读取订阅账号…</strong>
              <span>正在检查已接入的订阅凭证与配额快照。</span>
            </div>
          </div>
        ) : accounts.length === 0 ? (
          <div className="us-sub-empty is-welcome">
            <span className="us-sub-empty-marks" aria-hidden="true">
              {PROVIDER_ORDER.map((provider) => (
                <span key={provider} style={{ '--hue': PROVIDER_META[provider].hue } as React.CSSProperties}><ProviderIconBadge provider={provider} /></span>
              ))}
            </span>
            <div className="us-sub-empty-copy">
              <strong>暂未接入订阅账号</strong>
              <span>Claude、Codex、Antigravity 可用 OAuth 登录；本机 CLI 与 CLIProxyAPI 的凭证可自动扫描；GLM、DeepSeek 粘贴 API Key 即可查看用量或余额。</span>
            </div>
            <div className="us-sub-empty-btns">
              <button type="button" className="btn btn-sm" onClick={() => void state.scanLocal()} disabled={state.busyScan}>
                <FolderSearch size={13} /> 扫描本机凭证
              </button>
              <button type="button" className="btn btn-sm" onClick={() => state.openAuthModal('manual')}>
                <KeyRound size={13} /> 添加 API Key
              </button>
              <button type="button" className="btn btn-sm primary" onClick={() => state.openAuthModal('oauth')}>
                <Link2 size={13} /> OAuth 登录
              </button>
            </div>
          </div>
        ) : (
          <>
          {groups.length >= 2 ? (
            <SubscriptionOverview accounts={accounts} groups={groups} alertTiers={state.alertTiers} onSelect={revealProvider} />
          ) : null}
          <div className="us-pg-list" ref={listRef}>
            {groups.map(({ provider, accounts: groupAccounts }) => {
              const groupMeta = PROVIDER_META[provider]
              const collapsed = collapsedProviders.has(provider)
              const summary = summarizeProviderGroup(groupAccounts, state.alertTiers)
              const cliSlot = renderProviderCliSlot(provider)
              // 组头红色轻提示只认「最紧急」：第三档告急窗口或异常账号（一/二档不飙红）
              const hasAlert = summary.urgentCount > 0 || summary.errorCount > 0
              return (
                <section
                  key={provider}
                  className={`us-pg${collapsed ? ' is-collapsed' : ''}${hasAlert ? ' has-alert' : ''}`}
                  style={{ '--hue': groupMeta.hue } as React.CSSProperties}
                  data-provider={provider}
                  data-collapsed={collapsed ? 'true' : 'false'}
                >
                  <header className="us-pg-head">
                    <button
                      type="button"
                      className="us-pg-toggle"
                      aria-expanded={!collapsed}
                      data-provider-toggle={provider}
                      onClick={() => toggleProvider(provider)}
                    >
                      <ProviderIconBadge provider={provider} size="md" className="us-pg-ico" />
                      <span className="us-pg-title">
                        <span className="us-pg-name">{groupMeta.label}</span>
                        <span className="us-pg-count">{summary.count} 个账号</span>
                      </span>
                      <span className="us-pg-fold">
                        <span className="us-pg-fold-cue">{collapsed ? '展开' : '收起'}</span>
                        <ChevronDown size={14} className="us-pg-chevron" aria-hidden />
                      </span>
                      <span className="us-pg-summaries">
                        {summary.urgentCount > 0 ? (
                          <span className="us-pg-summary is-bad"><AlertTriangle size={11} aria-hidden /> {summary.urgentCount} 项告急</span>
                        ) : null}
                        {summary.errorCount > 0 ? (
                          <span className="us-pg-summary is-bad"><AlertTriangle size={11} aria-hidden /> {summary.errorCount} 项异常</span>
                        ) : null}
                        {summary.minRemainingPercent !== null ? (
                          <span className={`us-pg-summary ${summary.minTone || 'is-ok'}`}>最低剩 {summary.minRemainingPercent}%</span>
                        ) : summary.balanceSummary ? (
                          <span className="us-pg-summary is-balance">余额 {summary.balanceSummary}</span>
                        ) : null}
                      </span>
                    </button>
                    {cliSlot ? <div className="us-pg-tools">{cliSlot}</div> : null}
                  </header>

                  {!collapsed ? (
                    <div className="us-pg-body">
                      <div className="us-sub-cards">
                        {groupAccounts.map((acc) => {
                          const meta = PROVIDER_META[acc.provider]
                          const heading = formatAccountHeading(acc, meta.label)
                          const primaryName = heading || acc.email || acc.label
                          const showDistinctEmail = !!acc.email && acc.email.trim().toLowerCase() !== primaryName.trim().toLowerCase()
                          const showDistinctAccountId = !!acc.accountId && acc.accountId.trim().toLowerCase() !== primaryName.trim().toLowerCase() && acc.accountId.trim().toLowerCase() !== (acc.email?.trim().toLowerCase() ?? '')
                          const busy = state.busyAccountId === acc.id
                          const agyEmail = acc.provider === 'antigravity' && acc.email ? acc.email.trim().toLowerCase() : null
                          const agyCurrent = !!agyEmail && state.agyStatus?.installed === true && !!state.agyStatus.email && agyEmail === state.agyStatus.email.trim().toLowerCase()
                          const statusView = resolveAccountStatusView(acc, state.alertTiers, agyCurrent)
                          const sourceLabel = API_KEY_PROVIDERS.has(acc.provider) && acc.source === 'manual' ? 'API Key' : SOURCE_LABELS[acc.source]
                          return (
                            <article
                              key={acc.id}
                              className={`us-sub-card${statusView.isErrorCard ? ' is-error' : ''}${agyCurrent ? ' is-current' : ''}`}
                              style={{ '--hue': meta.hue } as React.CSSProperties}
                            >
                              <header className="us-sub-card-head">
                                <div className="us-sub-card-lead">
                                  <div className="us-sub-id-col">
                                    <div className="us-sub-id-row">
                                      <strong className="us-sub-id-name" title={acc.sourcePath ?? acc.label}>{primaryName}</strong>
                                    </div>
                                    <div className="us-sub-card-tags">
                                      {showDistinctEmail ? <span className="us-sub-id-email" title={acc.email}>{acc.email}</span> : null}
                                      {showDistinctAccountId ? <span className="us-sub-id-email" title={acc.accountId}>{acc.accountId}</span> : null}
                                      {acc.plan ? <span className="us-chip us-chip-plan">{acc.plan}</span> : null}
                                      <span className="us-chip us-chip-source">{sourceLabel}</span>
                                      {statusView.statusTag ? (
                                        <span className={`us-chip us-chip-status is-${statusView.statusTone}`}>{statusView.statusTag}</span>
                                      ) : null}
                                    </div>
                                  </div>
                                </div>
                                <div className="us-sub-card-foot">
                                  <span className="us-sub-foot-meta">
                                    {acc.lastCheckedAt ? `检查于 ${fmtTime(acc.lastCheckedAt)}` : '尚未检查'}
                                    {acc.canRefreshToken ? <em className="us-chip us-chip-renew">自动续期</em> : null}
                                  </span>
                                  {agyEmail && !agyCurrent && state.agyAvailable ? (
                                    <button
                                      type="button"
                                      className="btn btn-sm us-sub-switch-btn"
                                      title={`切换本机 agy CLI 到 ${acc.email}`}
                                      disabled={state.agySwitching}
                                      onClick={() => state.requestAgySwitch(acc.email)}
                                    >
                                      <ArrowLeftRight size={12} /> 切换到此账号
                                    </button>
                                  ) : null}
                                </div>
                                <div className="us-sub-card-ops">
                                  {agyCurrent ? <span className="us-chip us-chip-live"><CheckCircle2 size={10} /> 当前使用</span> : null}
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    title="刷新该账号配额"
                                    aria-label={`刷新 ${acc.label}`}
                                    disabled={busy || state.busyRefresh}
                                    onClick={() => void state.refreshQuota(acc.id)}
                                  >
                                    <RefreshCw size={13} className={busy ? 'spin' : ''} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    title="移除账号"
                                    aria-label={`移除 ${acc.label}`}
                                    onClick={() => void state.removeAccount(acc)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              </header>

                              {acc.provider === 'antigravity' && acc.quota && usesQuotaMatrix(acc.quota.windows) ? (
                                <QuotaMatrix windows={acc.quota.windows} alertTiers={state.alertTiers} />
                              ) : null}
                              {acc.quota && (acc.quota.credits || !(acc.provider === 'antigravity' && usesQuotaMatrix(acc.quota.windows))) ? (
                                <div className="us-sub-windows">
                                  {(acc.provider === 'antigravity' && usesQuotaMatrix(acc.quota.windows) ? [] : acc.quota.windows).map((w) => {
                                    const win = computeQuotaWindowView(w, state.alertTiers)
                                    const toneClass = win.tone || 'is-unknown'
                                    return (
                                      <div className="us-sub-win" key={w.id}>
                                        <div className="us-sub-win-top">
                                          <div className="us-sub-win-meta">
                                            <span className="us-sub-win-label">{w.label}</span>
                                            {win.alertTag ? (
                                              <span className={`us-sub-win-alert is-${win.alertLevel}`}>{win.alertTag}</span>
                                            ) : null}
                                            {win.resetText ? (
                                              <span className={`us-sub-win-reset${win.resetExpired ? ' is-expired' : ''}`} title={win.resetTooltip ?? undefined}>
                                                <Clock size={11} aria-hidden="true" />
                                                <span><ResetText text={win.resetText} /></span>
                                                {!win.resetExpired && win.resetClock && !win.resetText.includes(win.resetClock) ? (
                                                  <span className="us-sub-win-clock">· {win.resetClock}</span>
                                                ) : null}
                                              </span>
                                            ) : null}
                                          </div>
                                          <span className={`us-sub-win-num ${toneClass}`} title={formatQuotaPercentText(w)}>
                                            {win.rem !== null ? <>{win.rem}<small>%</small></> : '未知'}
                                          </span>
                                        </div>
                                        <div className={`us-sub-bar${win.rem === 0 ? ' is-empty' : ''}${win.isUnknown ? ' is-unknown' : ''}${win.hasBoth ? ' is-split' : ''}`}>
                                          <i
                                            className={`us-sub-bar-rem ${win.tone}${win.remPct === 0 ? ' is-zero' : ''}${win.remPct > 0 && win.usedPct === 0 ? ' is-full' : ''}`}
                                            style={{ width: `${win.remWidth}%` }}
                                          />
                                          {win.usedPct > 0 ? (
                                            <span
                                              className={`us-sub-bar-used${win.remPct === 0 ? ' is-full' : ''}`}
                                              style={{ width: `${win.usedWidth}%` }}
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                          {QUOTA_ALERT_LEVELS.map((level) => (
                                            state.alertTiers[level].enabled ? (
                                              <span
                                                key={level}
                                                className={`us-sub-bar-mark is-${level}`}
                                                style={{ left: `${state.alertTiers[level].remainingPercent}%` }}
                                                title={`${TIER_NAMES[level]}${TIER_TAGS[level]}：剩余 ≤ ${state.alertTiers[level].remainingPercent}%`}
                                              />
                                            ) : null
                                          ))}
                                        </div>
                                        <div className="us-sub-win-split" title={formatQuotaPercentText(w)}>
                                          <span className={`us-sub-rem ${toneClass}`}>
                                            <i aria-hidden="true" />
                                            {win.rem !== null ? `剩余 ${win.rem}%` : '剩余 未知'}
                                          </span>
                                          <span className="us-sub-used">
                                            <i aria-hidden="true" />
                                            {win.used !== null ? `已用 ${win.used}%` : '已用 未知'}
                                            {w.used !== undefined && w.limit !== undefined ? <small>({w.used}/{w.limit})</small> : null}
                                          </span>
                                        </div>
                                      </div>
                                    )
                                  })}
                                  {acc.quota?.credits ? (
                                    <div className="us-sub-credits">
                                      <span>{acc.quota.credits.label}</span>
                                      <strong>{acc.quota.credits.remaining ?? (acc.quota.credits.unlimited ? '不限额' : acc.quota.credits.detail ?? '未知')}</strong>
                                      {acc.quota.credits.remaining && acc.quota.credits.detail ? <small>{acc.quota.credits.detail}</small> : null}
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}

                              {statusView.issueMessage ? (
                                <div className="us-sub-err"><AlertTriangle size={12} /> <span>{statusView.issueMessage}</span></div>
                              ) : !acc.quota ? (
                                <div className="us-sub-idle">尚未拉取配额，点击右侧刷新查看实时额度。</div>
                              ) : acc.provider !== 'antigravity' && acc.quota.windows.length === 0 && !acc.quota.credits ? (
                                <div className="us-sub-idle">账号已连通，暂无返回的配额窗口数据。</div>
                              ) : null}
                            </article>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}
                </section>
              )
            })}
          </div>
          </>
        )
      ) : (
        !state.presetsLoaded && state.presetsError ? (
          <div className="us-sub-empty is-error" role="alert">
            <AlertTriangle size={20} />
            <div className="us-sub-empty-copy">
              <strong>API 预设读取失败</strong>
              <span>{state.presetsError}</span>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void state.retryLoad()}>
              <RefreshCw size={13} /> 重试
            </button>
          </div>
        ) : !state.presetsLoaded ? (
          <div className="us-sub-empty is-loading" role="status">
            <LoaderCircle size={18} className="spin" />
            <div className="us-sub-empty-copy">
              <strong>正在读取 API 预设…</strong>
              <span>正在读取当前工作台保存的端点配置。</span>
            </div>
          </div>
        ) : presets.length === 0 ? (
          <div className="us-sub-empty">
            <KeyRound size={20} />
            <div className="us-sub-empty-copy">
              <strong>还没有配置 API 预设</strong>
              <span>可在此集中管理兼容 OpenAI / Anthropic 的中转或官方端点，并实时探测延迟、可用模型数与账户余额。</span>
            </div>
            <button type="button" className="btn btn-sm primary" onClick={() => void state.openNewPreset()}>
              <Plus size={13} /> 新建预设
            </button>
          </div>
        ) : (
          <div className="us-sub-presets">
            {presets.map((preset) => {
              const probe = probes[preset.id]
              const probing = state.busyProbeId === preset.id
              return (
                <div className="us-sub-preset-row" key={preset.id}>
                  <div className="us-sub-preset-main">
                    <div className="us-sub-preset-title">
                      <strong>{preset.name}</strong>
                      <span className="us-chip">{preset.protocol ?? 'auto'}</span>
                      <code className="us-sub-key">{maskSecret(preset.apiKey)}</code>
                    </div>
                    <span className="us-sub-url" title={preset.baseURL}>{preset.baseURL}</span>
                  </div>
                  <div className="us-sub-preset-probe">
                    {probe ? (
                      probe.ok ? (
                        <span className="us-probe-chips">
                          <span className="us-probe-chip is-ok"><CheckCircle2 size={11} /> {probe.latencyMs}ms</span>
                          <span className="us-probe-chip">{probe.modelCount ?? 0} 模型</span>
                          {probe.balance ? <span className="us-probe-chip is-balance">{probe.balance}</span> : null}
                        </span>
                      ) : (
                        <span className="us-warn-text"><AlertTriangle size={12} /> {probe.error ?? '不可达'}</span>
                      )
                    ) : (
                      <span className="us-sub-idle">未探测</span>
                    )}
                  </div>
                  <div className="us-sub-preset-ops">
                    <button type="button" className="btn btn-sm" disabled={probing || state.busyRefresh} onClick={() => void state.probePreset(preset.id)}>
                      <Wifi size={12} className={probing ? 'spin' : ''} /> 探测
                    </button>
                    <button type="button" className="icon-btn" title="编辑预设" aria-label={`编辑 ${preset.name}`} onClick={() => state.setEditingPreset({ ...preset })}>
                      <Edit3 size={13} />
                    </button>
                    <button type="button" className="icon-btn" title="删除预设" aria-label={`删除 ${preset.name}`} onClick={() => void state.deletePreset(preset)}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )
      )}
    </section>
  )
}

export function SubscriptionModals({ state }: { state: SubscriptionMonitorState }) {
  const authLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.authModalOpen,
    onClose: state.closeAuthModal,
    kind: 'modal',
    name: 'subscription-auth',
    trap: true
  })
  const presetLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.editingPreset !== null,
    onClose: () => state.setEditingPreset(null),
    kind: 'modal',
    name: 'subscription-preset-editor',
    trap: true
  })
  const agyLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.agyModalOpen,
    onClose: state.closeAgySwitch,
    kind: 'modal',
    name: 'agy-switch',
    trap: true
  })

  if (!state.available) return null

  // agy 切换弹窗：展示完全由会话视图驱动（reject 已在 hook 里转成 failed 视图）
  const agyFailed = state.agySession?.state === 'failed' || state.agySession?.state === 'cancelled'
  const agyExchanging = state.agySubmitting && !!state.agySession?.sessionId

  return (
    <>
      {state.authModalOpen && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.closeAuthModal() }}>
          <div className="dialog us-sub-dialog" ref={authLayerRef} role="dialog" aria-modal="true" aria-label="接入订阅账号">
            <div className="dialog-head">
              <h2>接入订阅账号</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={state.closeAuthModal}><X size={15} /></button>
            </div>
            <div className="us-sub-modal-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={state.authModalTab === 'oauth'} className={state.authModalTab === 'oauth' ? 'active' : ''} onClick={() => state.setAuthModalTab('oauth')}>
                OAuth 登录
              </button>
              <button type="button" role="tab" aria-selected={state.authModalTab === 'manual'} className={state.authModalTab === 'manual' ? 'active' : ''} onClick={() => state.setAuthModalTab('manual')}>
                导入文件 / Token
              </button>
            </div>

            {state.authModalTab === 'oauth' ? (
              <div className="us-sub-modal-body">
                <p className="hint">使用与官方 CLI / CLIProxyAPI 相同的 OAuth PKCE 流程在浏览器中完成订阅登录，不会保存明文密码。</p>
                <div className="us-sub-oauth-btns">
                  {([['claude', 'Pro / Max 订阅'], ['codex', 'ChatGPT Plus / Pro 订阅'], ['antigravity', 'Google 账号']] as const).map(([provider, note]) => (
                    <button
                      key={provider}
                      type="button"
                      className="us-sub-oauth-pick"
                      style={{ '--hue': PROVIDER_META[provider].hue } as React.CSSProperties}
                      disabled={state.oauthSubmitting}
                      onClick={() => void state.startOAuth(provider)}
                    >
                      <ProviderIconBadge provider={provider} />
                      <span><strong>{PROVIDER_META[provider].label}</strong><small>{note}</small></span>
                      <Link2 size={14} aria-hidden="true" />
                    </button>
                  ))}
                </div>

                {state.oauthSession ? (
                  <div className="us-sub-oauth-step">
                    <div className="us-sub-oauth-status">
                      {state.oauthPending ? <LoaderCircle size={14} className="spin" /> : <CheckCircle2 size={14} />}
                      <span>
                        {state.oauthSession.mode === 'loopback'
                          ? `浏览器已打开授权页，正在监听 localhost:${state.oauthSession.provider === 'antigravity' ? '51121' : '1455'} 回调…（也可粘贴回调链接）`
                          : state.oauthSession.provider === 'claude' ? '浏览器已打开 Claude 授权页，请粘贴授权码（code#state）：' : '回调端口不可用，请粘贴浏览器中的回调链接或授权码：'}
                      </span>
                    </div>
                    {state.oauthSession.authUrl ? (
                      <div className="us-sub-oauth-link">
                        <input readOnly value={state.oauthSession.authUrl} aria-label="授权链接" onFocus={(e) => e.currentTarget.select()} />
                      </div>
                    ) : null}
                    <div className="us-sub-oauth-submit">
                      <input
                        value={state.oauthCodeInput}
                        onChange={(e) => state.setOauthCodeInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !state.oauthSubmitting && state.oauthCodeInput.trim()) {
                            e.preventDefault()
                            void state.submitOAuthCode()
                          }
                        }}
                        placeholder={state.oauthSession.provider === 'antigravity' ? '粘贴 localhost:51121 回调链接或授权码' : state.oauthSession.mode === 'loopback' ? '可选：粘贴 localhost:1455 回调链接' : '粘贴 code#state 或完整回调链接'}
                      />
                      <button type="button" className="btn primary" disabled={state.oauthSubmitting || !state.oauthCodeInput.trim()} onClick={() => void state.submitOAuthCode()}>
                        完成登录
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="us-sub-modal-body">
                <div className="us-sub-import-row">
                  <button type="button" className="btn" onClick={() => void state.importAuthFile()}>
                    <Upload size={14} /> 导入 CLIProxyAPI / CLI JSON 文件…
                  </button>
                  <span className="hint">支持 ~/.cli-proxy-api/*.json、.credentials.json、auth.json</span>
                </div>
                <div className="us-sub-divider" />
                <label className="field">
                  <span>服务商</span>
                  <select value={state.manualProvider} onChange={(e) => state.setManualProvider(e.target.value as SubscriptionProvider)}>
                    <option value="claude">Claude</option>
                    <option value="codex">Codex (ChatGPT)</option>
                    <option value="antigravity">Antigravity</option>
                    <option value="kimi">Kimi Code</option>
                    <option value="glm">GLM · 智谱 BigModel</option>
                    <option value="deepseek">DeepSeek（余额）</option>
                  </select>
                </label>
                {state.manualProvider === 'glm' && <label className="field">
                  <span>区域</span><select value={state.manualRegion} onChange={(e) => state.setManualRegion(e.target.value as 'cn' | 'intl')}>
                    <option value="cn">国内 BigModel</option><option value="intl">国际 Z.ai</option>
                  </select>
                </label>}
                <label className="field">
                  <span>备注名称</span>
                  <input value={state.manualLabel} onChange={(e) => state.setManualLabel(e.target.value)} placeholder="例如：主力订阅 / 工作账号" />
                </label>
                <label className="field">
                  <span>{API_KEY_PROVIDERS.has(state.manualProvider) ? 'API Key' : 'Access Token / API Key'}</span>
                  <input
                    type="password"
                    value={state.manualToken}
                    onChange={(e) => state.setManualToken(e.target.value)}
                    placeholder={state.manualProvider === 'glm' ? '粘贴 Coding Plan 的 API Key' : state.manualProvider === 'deepseek' ? '粘贴 DeepSeek 开放平台 API Key（sk-...）' : '粘贴 OAuth access_token'}
                  />
                </label>
                {state.manualProvider === 'deepseek' ? (
                  <p className="hint">通过 GET https://api.deepseek.com/user/balance 只读账户余额（充值余额 / 赠金），不发起模型调用、不消耗 Token。</p>
                ) : null}
                {state.manualProvider === 'codex' && (
                  <label className="field">
                    <span>ChatGPT Account ID（可选）</span>
                    <input value={state.manualAccountId} onChange={(e) => state.setManualAccountId(e.target.value)} placeholder="workspace / chatgpt_account_id" />
                  </label>
                )}
                <div className="dialog-footer">
                  <span className="hint">凭证仅保存在本机并优先经系统密钥库加密</span>
                  <button type="button" className="btn primary" disabled={state.manualSubmitting || !state.manualToken.trim()} onClick={() => void state.addManualToken()}>
                    添加账号
                  </button>
                </div>
              </div>
            )}

            {state.oauthError ? <div className="us-sub-err"><AlertTriangle size={12} /> <span>{state.oauthError}</span></div> : null}
          </div>
        </div>
      )}

      {state.editingPreset && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.setEditingPreset(null) }}>
          <div className="dialog" ref={presetLayerRef} role="dialog" aria-modal="true" aria-label="编辑 API 预设">
            <div className="dialog-head">
              <h2>API 预设</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => state.setEditingPreset(null)}><X size={15} /></button>
            </div>
            <label className="field">
              <span>名称</span>
              <input value={state.editingPreset.name} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, name: e.target.value })} placeholder="例如：OpenRouter / 公司网关" />
            </label>
            <label className="field">
              <span>协议</span>
              <select value={state.editingPreset.protocol ?? 'openai'} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, protocol: e.target.value as 'openai' | 'anthropic' })}>
                <option value="openai">OpenAI 兼容 (/v1)</option>
                <option value="anthropic">Anthropic (/v1/messages)</option>
              </select>
            </label>
            <label className="field">
              <span>Base URL</span>
              <input value={state.editingPreset.baseURL} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, baseURL: e.target.value })} placeholder="https://openrouter.ai/api/v1" />
            </label>
            <label className="field">
              <span>API Key</span>
              <input type="password" value={state.editingPreset.apiKey} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, apiKey: e.target.value })} placeholder="sk-..." />
            </label>
            <label className="field">
              <span>备注（可选）</span>
              <input value={state.editingPreset.note ?? ''} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, note: e.target.value })} placeholder="说明用途或套餐上限" />
            </label>
            <div className="dialog-footer">
              <span className="hint">与「Agent → API 预设」共用同一份配置</span>
              <button
                type="button"
                className="btn primary"
                disabled={!state.editingPreset.name.trim() || !state.editingPreset.baseURL.trim() || !state.editingPreset.apiKey.trim()}
                onClick={() => void state.savePreset()}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {state.agyModalOpen && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.closeAgySwitch() }}>
          <div className="dialog us-sub-dialog" ref={agyLayerRef} role="dialog" aria-modal="true" aria-label="切换 agy 账号">
            <div className="dialog-head">
              <h2>切换 agy 账号</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={state.closeAgySwitch}><X size={15} /></button>
            </div>
            {agyFailed ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <AlertTriangle size={14} />
                  <span>切换失败：{state.agySession?.error ?? '未知原因'}</span>
                </div>
                <div className="dialog-footer">
                  <span className="hint">重试会重新发起切换并打开 Google 授权页</span>
                  <div className="us-agy-modal-btns">
                    <button type="button" className="btn" onClick={state.closeAgySwitch}>关闭</button>
                    <button type="button" className="btn primary" onClick={() => void state.retryAgySwitch()}>重试</button>
                  </div>
                </div>
              </div>
            ) : state.agySession?.state === 'done' ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <CheckCircle2 size={14} />
                  <span>已切换到 {state.agySession.email ?? state.agySession.targetEmail ?? '目标账号'}</span>
                </div>
                <div className="dialog-footer">
                  <span className="hint">当前账号显示与订阅配额已刷新</span>
                  <button type="button" className="btn primary" onClick={state.closeAgySwitch}>关闭</button>
                </div>
              </div>
            ) : agyExchanging ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>正在完成登录…</span>
                </div>
              </div>
            ) : state.agySession?.state === 'awaiting_code' ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>已打开 Google 授权页，请登录 {state.agySession.targetEmail ?? '目标账号'} 并授权，然后把授权码粘贴到下面</span>
                </div>
                {state.agySession.authUrl ? (
                  <div className="us-agy-link">
                    <a
                      href={state.agySession.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => {
                        // Electron 内 target=_blank 只会弹空白窗：与 QuotaWidgetApp 一致走主进程 shell.openPath 用系统浏览器打开
                        e.preventDefault()
                        if (state.agySession?.authUrl) void bridge.openPath(state.agySession.authUrl)
                      }}
                    >{state.agySession.authUrl}</a>
                  </div>
                ) : null}
                <div className="us-sub-oauth-submit">
                  <input
                    value={state.agyCodeInput}
                    onChange={(e) => state.setAgyCodeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !state.agySubmitting && state.agyCodeInput.trim()) {
                        e.preventDefault()
                        void state.submitAgyCode()
                      }
                    }}
                    placeholder="粘贴授权码或完整回调 URL"
                  />
                  <button type="button" className="btn primary" disabled={state.agySubmitting || !state.agyCodeInput.trim()} onClick={() => void state.submitAgyCode()}>
                    完成切换
                  </button>
                  <button type="button" className="btn" onClick={state.closeAgySwitch}>取消</button>
                </div>
              </div>
            ) : (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>正在准备切换…</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
