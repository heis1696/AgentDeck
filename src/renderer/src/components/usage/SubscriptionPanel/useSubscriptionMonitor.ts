// 订阅监控与 API 预设状态管理 hook 及状态接口定义。

import { useCallback, useEffect, useRef, useState } from 'react'
import { bridge, type ApiPresetInfo } from '../../../api'
import { ui } from '../../../ui/interaction-center'
import { cloneDefaultQuotaAlertTiers, normalizeQuotaAlertTiers } from '../../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, OAuthStartResult, PresetProbeResult, QuotaAlertTiers, SubscriptionAccountView, SubscriptionProvider } from '../../../../../shared/subscriptions'
import { agySessionActive } from '../subscriptionMeta'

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
