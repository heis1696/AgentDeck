import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, CheckCircle2, FolderSearch, KeyRound, Link2, LoaderCircle, Plus, RefreshCw, ShieldCheck, Trash2, Upload, UserCog, UserPlus, Wifi, X, AlertTriangle, Edit3 } from 'lucide-react'
import { bridge, fmtTime, type ApiPresetInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { DEFAULT_QUOTA_THRESHOLD, dangerousQuotaWindows, isValidQuotaThreshold, quotaWindowIsDangerous } from '../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, OAuthStartResult, PresetProbeResult, SubscriptionAccountView, SubscriptionProvider, SubscriptionSource } from '../../../../shared/subscriptions'

const PROVIDER_META: Record<SubscriptionProvider, { label: string; hue: string }> = {
  claude: { label: 'Claude', hue: 'var(--backend-hue-3)' },
  codex: { label: 'Codex', hue: 'var(--backend-hue-2)' },
  antigravity: { label: 'Antigravity', hue: 'var(--backend-hue-1)' },
  kimi: { label: 'Kimi', hue: 'var(--backend-hue-4)' },
  glm: { label: 'GLM · 智谱 BigModel', hue: 'var(--backend-hue-5)' },
  deepseek: { label: 'DeepSeek', hue: 'var(--backend-hue-6)' }
}

/** 只认 API Key、没有 OAuth 的服务商（手动添加时用 Key 语义的文案） */
const API_KEY_PROVIDERS = new Set<SubscriptionProvider>(['glm', 'deepseek'])

const SOURCE_LABELS: Record<SubscriptionSource, string> = {
  oauth: 'OAuth',
  'local-cli': '本机 CLI',
  cliproxy: 'CLIProxyAPI',
  manual: '导入/Token'
}

function maskSecret(secret: string): string {
  const s = secret.trim()
  if (!s) return '—'
  if (s.length <= 10) return '••••'
  return `${s.slice(0, 6)}•••${s.slice(-4)}`
}

/** 去掉与左侧厂商徽标重复的前缀（如 "Claude (xxx)" -> "xxx"） */
function formatAccountHeading(acc: SubscriptionAccountView, providerLabel: string): string {
  const raw = acc.label.trim()
  const escaped = providerLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parenMatch = new RegExp(`^${escaped}\\s*\\((.+)\\)$`, 'i').exec(raw)
  if (parenMatch) return parenMatch[1].trim()
  const sepMatch = new RegExp(`^${escaped}\\s*[·:\\-/]\\s*(.+)$`, 'i').exec(raw)
  if (sepMatch) return sepMatch[1].trim()
  if (raw.toLowerCase() === providerLabel.toLowerCase()) return acc.email?.trim() ?? ''
  return raw
}

/** agy CLI 当前账号一行文案：检测中 / 未安装 / 未登录 / 当前邮箱 */
function formatAgyStatusLine(status: AgyAccountStatus | null): string {
  if (!status) return '检测中…'
  if (!status.installed) return '未检测到 agy CLI'
  return status.email ?? '未登录'
}

/** agy 切换会话是否仍在进行中（关闭弹窗前要据此 cancel，避免残留 logout / login 进程） */
function agySessionActive(session: AgySwitchSessionView | null): boolean {
  return !!session && (session.state === 'preparing' || session.state === 'awaiting_code' || session.state === 'exchanging')
}

export interface SubscriptionMonitorState {
  available: boolean
  tab: 'quotas' | 'presets'
  setTab: (tab: 'quotas' | 'presets') => void
  accounts: SubscriptionAccountView[]
  threshold: number
  setThreshold: (value: number) => void
  presets: ApiPresetInfo[]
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
  const [threshold, setThresholdState] = useState(DEFAULT_QUOTA_THRESHOLD)
  const [presets, setPresets] = useState<ApiPresetInfo[]>([])
  const [probes, setProbes] = useState<Record<string, PresetProbeResult>>({})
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

  const reload = useCallback(async () => {
    if (!api) return
    const [accRes, presetRes] = await Promise.allSettled([api.list(), bridge.presets.list()])
    if (accRes.status === 'fulfilled') setAccounts(accRes.value)
    if (presetRes.status === 'fulfilled') setPresets(presetRes.value)
  }, [api])

  useEffect(() => {
    if (!api) return
    void reload()
    void api.getThreshold?.().then(setThresholdState).catch(() => {})
    return api.onUpdated?.(({ accounts: next, threshold: value }) => { setAccounts(next); setThresholdState(value) })
  }, [api, reload])
  const setThreshold = (value: number) => {
    if (!isValidQuotaThreshold(value) || !api?.setThreshold) return
    void api.setThreshold(value).then(setThresholdState).catch(() => ui.toast.error('保存危险线失败'))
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
    if (!window.confirm(`将退出当前账号 ${current}，并用系统浏览器打开 Google 授权页。请在授权后把页面显示的授权码粘贴回来。若 agy 任务正在运行请先等待其结束。`)) return
    void startAgySwitch(targetEmail)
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
  }

  const agySwitching = agySubmitting || agySessionActive(agySession)

  return {
    threshold, setThreshold,
    available: !!api,
    tab, setTab,
    accounts, presets, probes,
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

export function SubscriptionDangerBanner({ state }: { state: SubscriptionMonitorState }) {
  if (!state.available) return null
  const items = state.accounts.flatMap((account) => dangerousQuotaWindows(account.quota, state.threshold).map((window) => ({ account, window })))
  if (!items.length) return null
  return <div className="data-state-banner data-state-stale" role="status" data-subscription-danger>
    <div>{items.map(({ account, window }) => <div key={`${account.id}:${window.id}`}>
      危险：{account.label} · {PROVIDER_META[account.provider].label} · {window.label} · 已用 {window.usedPercent ?? (100 - (window.remainingPercent ?? 100))}% · {window.resetLabel ?? (window.resetAt ? new Date(window.resetAt).toLocaleString() : '重置时间未知')}
    </div>)}</div>
  </div>
}

export function SubscriptionPanel({ state }: { state: SubscriptionMonitorState }) {
  if (!state.available) return null
  const { tab, setTab, accounts, presets, probes } = state

  return (
    <section className="us-panel us-sub" data-subscription-panel>
      <div className="us-sub-head">
        <div className="us-sub-title">
          <h3><ShieldCheck size={14} className="us-hicon" />订阅与 API 配额</h3>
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
          {tab === 'quotas' ? (
            <>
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
          ) : (
            <>
              <button type="button" className="btn btn-sm" onClick={() => void state.probeAllPresets()} disabled={state.busyRefresh || presets.length === 0}>
                <Wifi size={13} className={state.busyRefresh ? 'spin' : ''} /> 全部探测
              </button>
              <button type="button" className="btn btn-sm primary" onClick={() => void state.openNewPreset()}>
                <Plus size={13} /> 新建预设
              </button>
            </>
          )}
        </div>
      </div>

      {state.agyAvailable && tab === 'quotas' ? (
        <div className="us-agy" data-agy-account>
          <div className="us-agy-info">
            <span className="us-agy-label"><UserCog size={13} className="us-hicon" />agy CLI 当前账号</span>
            <span className={`us-agy-email${state.agyStatus?.installed && state.agyStatus.email ? '' : ' is-off'}`}>{formatAgyStatusLine(state.agyStatus)}</span>
          </div>
          <div className="us-agy-ops">
            <button type="button" className="icon-btn" title="刷新当前账号" aria-label="刷新 agy 当前账号" disabled={state.agyRefreshing || state.agySwitching} onClick={() => void state.refreshAgyStatus()}>
              <RefreshCw size={13} className={state.agyRefreshing ? 'spin' : ''} />
            </button>
            <button type="button" className="btn btn-sm" disabled={state.agySwitching} onClick={() => state.requestAgySwitch()}>
              <UserPlus size={13} /> 登录其他账号
            </button>
          </div>
        </div>
      ) : null}

      {tab === 'quotas' && <label>用量危险线 <select aria-label="用量危险线" value={state.threshold} onChange={(event) => state.setThreshold(Number(event.currentTarget.value))}>
        {Array.from({ length: 51 }, (_, index) => index + 50).map((value) => <option key={value} value={value}>{value}%</option>)}
      </select></label>}
      {tab === 'quotas' ? (
        accounts.length === 0 ? (
          <div className="us-sub-empty">
            <ShieldCheck size={20} />
            <div className="us-sub-empty-copy">
              <strong>暂未接入订阅账号</strong>
              <span>支持 Claude / Codex / Antigravity 一键 OAuth 登录，也可自动发现本机 ~/.claude、~/.codex 与 CLIProxyAPI (~/.cli-proxy-api) 凭证文件来实时查看 5 小时 / 周限额；GLM / DeepSeek 可直接粘贴 API Key 查看用量与余额。</span>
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
          <div className="us-sub-cards">
            {accounts.map((acc) => {
              const meta = PROVIDER_META[acc.provider]
              const heading = formatAccountHeading(acc, meta.label)
              const busy = state.busyAccountId === acc.id
              const agyEmail = acc.provider === 'antigravity' && acc.email ? acc.email.trim().toLowerCase() : null
              const agyCurrent = !!agyEmail && state.agyStatus?.installed === true && !!state.agyStatus.email && agyEmail === state.agyStatus.email.trim().toLowerCase()
              return (
                <article
                  key={acc.id}
                  className={`us-sub-card ${acc.status === 'error' || acc.status === 'expired' || dangerousQuotaWindows(acc.quota, state.threshold).length ? 'is-error' : ''}`}
                  style={{ '--hue': meta.hue } as React.CSSProperties}
                >
                  <header className="us-sub-card-head">
                    <div className="us-sub-card-id">
                      <span className="us-sub-provider"><i />{meta.label}</span>
                      {heading ? <strong title={acc.sourcePath ?? acc.label}>{heading}</strong> : null}
                      {acc.plan ? <span className="us-chip">{acc.plan}</span> : null}
                      <span className="us-chip">{API_KEY_PROVIDERS.has(acc.provider) && acc.source === 'manual' ? 'API Key' : SOURCE_LABELS[acc.source]}</span>
                      {agyCurrent ? <span className="us-chip">使用中</span> : null}
                    </div>
                    <div className="us-sub-card-ops">
                      {agyEmail && !agyCurrent && state.agyAvailable ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={`切换本机 agy CLI 到 ${acc.email}`}
                          disabled={state.agySwitching}
                          onClick={() => state.requestAgySwitch(acc.email)}
                        >
                          <ArrowLeftRight size={12} /> 切换到此账号
                        </button>
                      ) : null}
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

                  {acc.quota?.windows.length ? (
                    <div className="us-sub-windows">
                      {acc.quota.windows.map((w) => {
                        const used = w.usedPercent ?? (w.remainingPercent !== null ? Math.max(0, 100 - w.remainingPercent) : null)
                        const barTone = used === null ? '' : quotaWindowIsDangerous(w, state.threshold) || used >= 90 ? 'is-bad' : used >= 75 ? 'is-warn' : 'is-ok'
                        const pctText = used !== null
                          ? `已用 ${used}%${w.used !== undefined && w.limit !== undefined ? ` (${w.used}/${w.limit})` : ''}`
                          : w.remainingPercent !== null
                            ? `剩余 ${w.remainingPercent}%`
                            : '—'
                        return (
                          <div className="us-sub-win" key={w.id}>
                            <div className="us-sub-win-meta">
                              <span className="us-sub-win-label">{w.label}</span>
                              <span className="us-sub-win-stat">
                                <b>{pctText}</b>
                                {w.resetLabel ? <small>{w.resetLabel}</small> : null}
                              </span>
                            </div>
                            <div className="us-sub-bar">
                              <i className={barTone} style={{ width: `${used !== null ? Math.min(100, Math.max(used > 0 ? 3 : 0, used)) : 0}%` }} />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}

                  {acc.quota?.credits ? (
                    <div className="us-sub-credits">
                      <span>{acc.quota.credits.label}</span>
                      <strong>{acc.quota.credits.remaining ?? acc.quota.credits.detail ?? '—'}</strong>
                      {acc.quota.credits.remaining && acc.quota.credits.detail ? <small>{acc.quota.credits.detail}</small> : null}
                    </div>
                  ) : null}

                  {acc.error ? (
                    <div className="us-sub-err"><AlertTriangle size={12} /> <span>{acc.error}</span></div>
                  ) : !acc.quota ? (
                    <div className="us-sub-idle">尚未拉取配额，点击右上角刷新查看实时窗口。</div>
                  ) : acc.quota.windows.length === 0 && !acc.quota.credits ? (
                    <div className="us-sub-idle">账号已连通，暂无返回的配额窗口数据。</div>
                  ) : null}

                  <footer className="us-sub-card-foot">
                    <span>{acc.lastCheckedAt ? `检查于 ${fmtTime(acc.lastCheckedAt)}` : '待检查'}</span>
                    {acc.canRefreshToken ? <span>支持自动续期</span> : null}
                  </footer>
                </article>
              )
            })}
          </div>
        )
      ) : (
        presets.length === 0 ? (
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
                        <span className="us-ok-text">
                          <CheckCircle2 size={12} /> {probe.latencyMs}ms · {probe.modelCount ?? 0} 模型
                          {probe.balance ? ` · ${probe.balance}` : ''}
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
                  <button type="button" className="btn" disabled={state.oauthSubmitting} onClick={() => void state.startOAuth('claude')}>
                    <Link2 size={14} /> Claude (Pro / Max) OAuth
                  </button>
                  <button type="button" className="btn" disabled={state.oauthSubmitting} onClick={() => void state.startOAuth('codex')}>
                    <Link2 size={14} /> Codex (ChatGPT Plus / Pro) OAuth
                  </button>
                  <button type="button" className="btn" disabled={state.oauthSubmitting} onClick={() => void state.startOAuth('antigravity')}>
                    <Link2 size={14} /> Antigravity OAuth
                  </button>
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
                    <a href={state.agySession.authUrl} target="_blank" rel="noreferrer">{state.agySession.authUrl}</a>
                  </div>
                ) : null}
                <div className="us-sub-oauth-submit">
                  <input
                    value={state.agyCodeInput}
                    onChange={(e) => state.setAgyCodeInput(e.target.value)}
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
