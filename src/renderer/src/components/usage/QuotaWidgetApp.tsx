import { QuotaMatrix, usesQuotaMatrix } from './QuotaMatrix'
// 订阅配额悬浮小窗（?window=quota-widget）独立渲染树：310–520px 桌面 HUD。
// 与主窗 SubscriptionPanel 共用 subscriptionMeta / subscriptionVisuals 的展示口径
// （厂商配色/图标/简称、配额语义色、状态判定、agy 状态文案），但状态自持：只更新本地 UI 与内联提示条，
// 绝不调用 bridge.notify（桌面告警通知由主窗 App.tsx 统一发送，小窗隐藏后主窗仍照常提醒）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, ExternalLink, FolderSearch, LoaderCircle, Pin, PinOff, RefreshCw, ShieldCheck, X } from 'lucide-react'
import {
  bridge,
  fmtTime,
  quotaWidgetClose,
  quotaWidgetGetState,
  quotaWidgetOpenUsageView,
  quotaWidgetSetPinned,
  subscribeQuotaWidgetState
} from '../../api'
import { QUOTA_ALERT_LEVELS, accountNeedsUrgentAttention, cloneDefaultQuotaAlertTiers, normalizeQuotaAlertTiers } from '../../../../shared/subscriptions'
import type {
  AgyAccountStatus,
  AgySwitchSessionView,
  QuotaAlertTiers,
  QuotaWidgetState,
  SubscriptionAccountView,
  SubscriptionProvider
} from '../../../../shared/subscriptions'
import type { AppSettings } from '../../../../shared/types'
import {
  PROVIDER_META,
  agySessionActive,
  formatQuotaPercentText,
  formatAccountHeading,
  formatAgyStatusLine,
  formatAlertTiersBrief,
  hasValidResetTimestamp
} from './subscriptionMeta'
import {
  ProviderIconBadge,
  ResetText,
  computeQuotaWindowView,
  formatLatestCheckTime,
  resolveAccountStatusView,
  useQuotaClockNow
} from './subscriptionVisuals'

export function QuotaWidgetApp() {
  const api = bridge.subscriptions
  const agyApi = bridge.agyAccount
  const agyAvailable = !!agyApi

  const [accounts, setAccounts] = useState<SubscriptionAccountView[]>([])
  const [accountsLoaded, setAccountsLoaded] = useState(!api)
  const [accountsError, setAccountsError] = useState<string | null>(api ? null : '当前环境未挂载订阅监控接口')
  // 三档剩余预警档位：与主窗共用主进程落盘配置，告急判定/胶囊/刻度线都以它为准
  const [alertTiers, setAlertTiersState] = useState<QuotaAlertTiers>(() => cloneDefaultQuotaAlertTiers())
  // 小窗渲染树只在无边框窗存在（打开态）时挂载：初始即 open=true。
  // 若初始 false，用户在 quotaWidgetGetState() 返回前点「切号」，startAgySwitch 拿到会话后
  // 会被 openRef=false 误判为「窗已藏」而静默取消；旧 preload 无 getState 时也靠这个初值兜底，
  // 真正的关闭以 subscribeQuotaWidgetState 广播的 open=false 为准（届时 cancelAgyFlow 兜底）。
  const [widgetState, setWidgetState] = useState<QuotaWidgetState>({ open: true, pinned: true, shortcut: '', shortcutRegistered: false })
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)
  const [providerFilter, setProviderFilter] = useState<'all' | SubscriptionProvider>('all')
  const [busyRefresh, setBusyRefresh] = useState(false)
  const [busyScan, setBusyScan] = useState(false)
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null)

  // agy 当前账号与内联切号流（确认条 → preparing/awaiting_code/exchanging/done/failed）
  const [agyStatus, setAgyStatus] = useState<AgyAccountStatus | null>(null)
  const [agyRefreshing, setAgyRefreshing] = useState(false)
  const [agyConfirm, setAgyConfirm] = useState<{ targetEmail: string | null } | null>(null)
  const [agySession, setAgySession] = useState<AgySwitchSessionView | null>(null)
  const [agyCodeInput, setAgyCodeInput] = useState('')
  const [agyBusy, setAgyBusy] = useState(false)

  // 回调里要读「此刻」的值而不用重新登记依赖的镜像：切号会话 / 确认条 / 小窗开关
  const agySessionRef = useRef<AgySwitchSessionView | null>(null)
  agySessionRef.current = agySession
  const agyConfirmRef = useRef(agyConfirm)
  agyConfirmRef.current = agyConfirm
  const openRef = useRef(widgetState.open)
  openRef.current = widgetState.open
  const mountedRef = useRef(true)
  const listSeqRef = useRef(0)
  const widgetStateSeqRef = useRef(0)
  const desiredPinnedRef = useRef(widgetState.pinned)
  const pinReqSeqRef = useRef(0)
  const pinSettledSeqRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const applyWidgetState = useCallback((next: QuotaWidgetState) => {
    widgetStateSeqRef.current += 1
    if (pinReqSeqRef.current === pinSettledSeqRef.current) {
      desiredPinnedRef.current = next.pinned
      setWidgetState(next)
    } else {
      setWidgetState((prev) => ({ ...next, pinned: prev.pinned }))
    }
  }, [])

  /* ------------------------------------------------------------ 数据装载与广播同步 */

  const loadAccounts = useCallback(async () => {
    if (!api) return
    const seq = ++listSeqRef.current
    try {
      const next = await api.list()
      if (!mountedRef.current || seq !== listSeqRef.current) return
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
    } catch (err) {
      if (!mountedRef.current || seq !== listSeqRef.current) return
      setAccountsError(err instanceof Error ? err.message : String(err))
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    let active = true
    let tiersPushed = false
    // Listen before loading. A push supersedes any older list response, including errors.
    const unsubscribe = api.onUpdated?.(({ accounts: next, alertTiers: tiers }) => {
      if (!active) return
      listSeqRef.current++
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
      if (tiers) {
        tiersPushed = true
        setAlertTiersState(normalizeQuotaAlertTiers(tiers))
      }
    })
    void loadAccounts()
    void api.getAlertTiers?.().then((tiers) => {
      if (active && !tiersPushed) setAlertTiersState(normalizeQuotaAlertTiers(tiers))
    }).catch(() => {})
    return () => {
      active = false
      listSeqRef.current++
      unsubscribe?.()
    }
  }, [api, loadAccounts])

  useEffect(() => {
    let cancelled = false
    const seqAtMount = widgetStateSeqRef.current
    void quotaWidgetGetState().then((state) => {
      if (cancelled || widgetStateSeqRef.current !== seqAtMount) return
      desiredPinnedRef.current = state.pinned
      setWidgetState(state)
    }).catch(() => {})
    const unsubscribe = subscribeQuotaWidgetState(applyWidgetState)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [applyWidgetState])

  const togglePinned = useCallback(() => {
    const nextPinned = !desiredPinnedRef.current
    desiredPinnedRef.current = nextPinned
    const reqSeq = ++pinReqSeqRef.current
    widgetStateSeqRef.current += 1
    setWidgetState((prev) => ({ ...prev, pinned: nextPinned }))
    void quotaWidgetSetPinned(nextPinned).then((next) => {
      if (reqSeq > pinSettledSeqRef.current) pinSettledSeqRef.current = reqSeq
      if (!mountedRef.current || reqSeq !== pinReqSeqRef.current) return
      desiredPinnedRef.current = next.pinned
      widgetStateSeqRef.current += 1
      setWidgetState(next)
    }).catch(() => {
      if (reqSeq > pinSettledSeqRef.current) pinSettledSeqRef.current = reqSeq
      if (!mountedRef.current || reqSeq !== pinReqSeqRef.current) return
      void quotaWidgetGetState().then((state) => {
        if (!mountedRef.current || pinReqSeqRef.current !== reqSeq) return
        desiredPinnedRef.current = state.pinned
        widgetStateSeqRef.current += 1
        setWidgetState(state)
      }).catch(() => {})
    })
  }, [])

  useEffect(() => {
    void bridge.settings.get().then(setSettings).catch(() => {})
    return bridge.settings.onUpdated(setSettings)
  }, [])

  useEffect(() => {
    if (!agyApi) return
    void agyApi.status().then(setAgyStatus).catch(() => {})
    return agyApi.onStatus(setAgyStatus)
  }, [agyApi])

  // 深浅主题与字号同步：settings.theme + system 跟随；--ui-font-size 与主窗同源
  useEffect(() => {
    const theme = settings?.theme ?? 'light'
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const apply = () => {
      document.documentElement.classList.toggle('light', theme === 'light' || (theme === 'system' && mq.matches))
      document.documentElement.style.setProperty('--ui-font-size', `${settings?.uiFontSize ?? 14}px`)
      document.documentElement.dataset.skin = settings?.skin ?? 'obsidian'
      document.documentElement.dataset.effects = settings?.calmEffects ? 'calm' : 'full'
    }
    apply()
    if (theme === 'system') { mq.addEventListener('change', apply); return () => mq.removeEventListener('change', apply) }
  }, [settings?.theme, settings?.uiFontSize, settings?.skin, settings?.calmEffects])

  /* ------------------------------------------------------------ 刷新与扫描 */

  const refreshAgyStatus = useCallback(async () => {
    if (!agyApi) return
    setAgyRefreshing(true)
    try {
      setAgyStatus(await agyApi.status())
    } catch {
      // 查询失败保留上一次显示
    } finally {
      setAgyRefreshing(false)
    }
  }, [agyApi])

  const refreshAll = useCallback(async () => {
    if (!api || busyRefresh || busyScan) return
    setBusyRefresh(true)
    try {
      const next = await api.refreshQuota()
      if (!mountedRef.current) return
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
    } catch (err) {
      setNotice({ tone: 'error', text: `配额查询失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      if (mountedRef.current) setBusyRefresh(false)
    }
  }, [api, busyRefresh, busyScan])

  const refreshOne = useCallback(async (accountId: string) => {
    if (!api) return
    setBusyAccountId(accountId)
    try {
      const next = await api.refreshQuota(accountId)
      if (!mountedRef.current) return
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
    } catch (err) {
      setNotice({ tone: 'error', text: `配额查询失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      if (mountedRef.current) setBusyAccountId(null)
    }
  }, [api])

  const scanLocal = useCallback(async () => {
    if (!api || busyScan) return
    setBusyScan(true)
    try {
      const res = await api.scanLocal()
      if (!mountedRef.current) return
      setAccounts(res.accounts)
      setAccountsLoaded(true)
      setAccountsError(null)
      setNotice({ tone: 'info', text: res.discoveredCount ? `已扫描到 ${res.discoveredCount} 个本机 CLI 凭证` : '未发现新的本机 CLI 凭证' })
    } catch (err) {
      setNotice({ tone: 'error', text: `扫描失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      if (mountedRef.current) setBusyScan(false)
    }
  }, [api, busyScan])

  /** done 后的静默配额刷新：不带全量 busy 闪烁，失败不打扰 */
  const refreshQuotaSilent = useCallback(() => {
    if (!api) return
    void api.refreshQuota().then((next) => {
      if (!mountedRef.current) return
      setAccounts(next)
      setAccountsLoaded(true)
      setAccountsError(null)
    }).catch(() => {})
  }, [api])

  /* ------------------------------------------------------------ agy 内联切号流 */

  /** 关闭/取消切号流：会话仍在进行中时先通知主进程取消（kill 登录进程），防孤儿进程 */
  const cancelAgyFlow = useCallback(() => {
    const session = agySessionRef.current
    if (agyApi && session?.sessionId && agySessionActive(session)) {
      void agyApi.switchCancel(session.sessionId).catch(() => {})
    }
    setAgyConfirm(null)
    setAgySession(null)
    setAgyCodeInput('')
  }, [agyApi])

  const startAgySwitch = useCallback(async (targetEmail: string | null) => {
    if (!agyApi || agyBusy) return
    setAgyConfirm(null)
    setAgySession(null)
    setAgyCodeInput('')
    setAgyBusy(true)
    try {
      const res = await agyApi.switchStart(targetEmail ?? undefined)
      if (!mountedRef.current || !openRef.current) {
        // 等待期间小窗已被卸载/隐藏：静默取消刚建好的会话，避免残留登录进程
        if (res.sessionId) void agyApi.switchCancel(res.sessionId).catch(() => {})
        return
      }
      agySessionRef.current = res
      setAgySession(res)
      // 已是该账号的短路 done 也走同一刷新：更新当前账号显示 + 触发一次配额刷新
      if (res.state === 'done') {
        void refreshAgyStatus()
        refreshQuotaSilent()
      }
    } catch (err) {
      if (!mountedRef.current || !openRef.current) return
      const view: AgySwitchSessionView = { sessionId: '', state: 'failed', targetEmail, authUrl: null, email: null, error: err instanceof Error ? err.message : String(err) }
      agySessionRef.current = view
      setAgySession(view)
    } finally {
      if (mountedRef.current) setAgyBusy(false)
    }
  }, [agyApi, agyBusy, refreshAgyStatus, refreshQuotaSilent])

  const submitAgyCode = useCallback(async () => {
    const code = agyCodeInput.trim()
    const session = agySessionRef.current
    if (!agyApi || !session?.sessionId || !code || agyBusy) return
    setAgyBusy(true)
    try {
      const res = await agyApi.switchSubmit(session.sessionId, code)
      if (!mountedRef.current || !openRef.current) {
        if (res.sessionId) void agyApi.switchCancel(res.sessionId).catch(() => {})
        return
      }
      agySessionRef.current = res
      setAgySession(res)
      setAgyCodeInput('')
      if (res.state === 'done') {
        void refreshAgyStatus()
        refreshQuotaSilent()
      }
    } catch (err) {
      // 会话失效（闲置 10 分钟被主进程自动取消等）转成 failed 视图，可重试不卡死
      if (!mountedRef.current || !openRef.current) return
      const view: AgySwitchSessionView = { ...session, state: 'failed', error: err instanceof Error ? err.message : String(err) }
      agySessionRef.current = view
      setAgySession(view)
    } finally {
      if (mountedRef.current) setAgyBusy(false)
    }
  }, [agyApi, agyBusy, agyCodeInput, refreshAgyStatus, refreshQuotaSilent])

  // 防孤儿进程三闸：卸载 / 被隐藏（quota-widget:state open=false）/ Esc 取消 → 立即 switchCancel
  useEffect(() => () => cancelAgyFlow(), [cancelAgyFlow])
  useEffect(() => {
    if (widgetState.open === false) cancelAgyFlow()
  }, [widgetState.open, cancelAgyFlow])

  // Esc 分层：先关 agy 确认条/切号流（含取消登录进程），再按 Esc 隐藏小窗
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (agySessionRef.current || agyConfirmRef.current) {
        event.preventDefault()
        cancelAgyFlow()
        return
      }
      void quotaWidgetClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cancelAgyFlow])

  /* ------------------------------------------------------------ 派生视图 */

  // 顶栏告急胶囊：只认「最紧急」——第三档告急（已启用）或账号本身 error / expired
  const urgentAccounts = useMemo(
    () => accounts.filter((account) => accountNeedsUrgentAttention(account, alertTiers)),
    [accounts, alertTiers]
  )
  const providerCounts = useMemo(() => {
    const counts = new Map<SubscriptionProvider, number>()
    for (const account of accounts) counts.set(account.provider, (counts.get(account.provider) ?? 0) + 1)
    return [...counts.entries()]
  }, [accounts])
  const filtered = providerFilter === 'all' ? accounts : accounts.filter((account) => account.provider === providerFilter)
  const agyEmailNorm = agyStatus?.email?.trim().toLowerCase() ?? null
  const agyOnline = !!agyStatus?.installed && !!agyStatus.email
  const agyDotTone = !agyStatus ? 'is-pending' : agyOnline ? 'is-on' : 'is-off'
  const agySwitching = agyBusy || agySessionActive(agySession)
  const freshnessText = useMemo(() => formatLatestCheckTime(accounts, fmtTime), [accounts])
  const hasResetDeadline = useMemo(() => hasValidResetTimestamp(accounts), [accounts])
  const now = useQuotaClockNow(widgetState.open !== false && hasResetDeadline, accounts)

  // 筛选失效自动复位：远端移除某厂商最后一个账号后（或只剩一个厂商、筛选条整个隐藏），
  // 若仍停在该厂商筛选，列表会永久空窗——自动回落到「全部」。
  useEffect(() => {
    if (providerFilter !== 'all' && (providerCounts.length < 2 || !accounts.some((a) => a.provider === providerFilter))) {
      setProviderFilter('all')
    }
  }, [providerFilter, providerCounts, accounts])

  const renderAgyFlow = () => {
    if (!agySession && agyBusy) {
      // start 在途（尚未拿到会话）：无缝切入 preparing，确认条不留空窗
      return (
        <div className="qw-agy-flow" data-qw-agy-flow role="status">
          <span className="qw-flow-line"><LoaderCircle size={11} className="spin" aria-hidden="true" /> 正在准备切换…</span>
        </div>
      )
    }
    if (agySession) {
      const failed = agySession.state === 'failed' || agySession.state === 'cancelled'
      const done = agySession.state === 'done'
      const exchanging = agyBusy && !!agySession.sessionId
      if (failed) {
        return (
          <div className="qw-agy-flow" data-qw-agy-flow role="status">
            <span className="qw-flow-line is-error"><AlertTriangle size={11} aria-hidden="true" /> 切换失败：{agySession.error ?? '未知原因'}</span>
            <div className="qw-flow-btns">
              <button type="button" className="btn btn-sm" onClick={() => cancelAgyFlow()}>关闭</button>
              <button type="button" className="btn btn-sm primary" onClick={() => void startAgySwitch(agySession.targetEmail)}>重试</button>
            </div>
          </div>
        )
      }
      if (done) {
        return (
          <div className="qw-agy-flow" data-qw-agy-flow role="status">
            <span className="qw-flow-line is-ok"><CheckCircle2 size={11} aria-hidden="true" /> 已切换到 {agySession.email ?? agySession.targetEmail ?? '目标账号'}</span>
            <div className="qw-flow-btns">
              <button type="button" className="btn btn-sm primary" onClick={() => cancelAgyFlow()}>完成</button>
            </div>
          </div>
        )
      }
      if (exchanging) {
        return (
          <div className="qw-agy-flow" data-qw-agy-flow role="status">
            <span className="qw-flow-line"><LoaderCircle size={11} className="spin" aria-hidden="true" /> 正在完成登录…</span>
          </div>
        )
      }
      if (agySession.state === 'awaiting_code') {
        const authUrl = agySession.authUrl
        return (
          <div className="qw-agy-flow" data-qw-agy-flow role="status">
            <span className="qw-flow-line"><LoaderCircle size={11} className="spin" aria-hidden="true" /> 已打开 Google 授权页，请登录 {agySession.targetEmail ?? '目标账号'} 并授权</span>
            {authUrl ? (
              <a
                className="qw-flow-link"
                href={authUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  // 无边框小窗的 target=_blank 只会弹空白 Electron 窗：走主进程 shell.openExternal 用系统浏览器打开
                  if (typeof bridge?.openPath === 'function') {
                    e.preventDefault()
                    void bridge.openPath(authUrl).catch(() => {})
                  }
                }}
              >打开授权页</a>
            ) : null}
            <div className="qw-flow-input">
              <input
                value={agyCodeInput}
                onChange={(e) => setAgyCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !agyBusy && agyCodeInput.trim()) {
                    e.preventDefault()
                    void submitAgyCode()
                  }
                }}
                placeholder="粘贴授权码或完整回调 URL"
                aria-label="agy 授权码"
              />
              <button type="button" className="btn btn-sm primary" disabled={agyBusy || !agyCodeInput.trim()} onClick={() => void submitAgyCode()}>完成切换</button>
              <button type="button" className="btn btn-sm" onClick={() => cancelAgyFlow()}>取消</button>
            </div>
          </div>
        )
      }
      return (
        <div className="qw-agy-flow" data-qw-agy-flow role="status">
          <span className="qw-flow-line"><LoaderCircle size={11} className="spin" aria-hidden="true" /> 正在准备切换…</span>
        </div>
      )
    }
    if (agyConfirm) {
      const current = agyStatus?.email ?? '（未登录）'
      return (
        <div className="qw-agy-flow" data-qw-agy-flow>
          <span className="qw-flow-line">将退出 <b>{current}</b>，切换到 <b>{agyConfirm.targetEmail ?? '登录页自选账号'}</b></span>
          <span className="qw-flow-hint">若有运行中的 agy 任务请先等待其结束</span>
          <div className="qw-flow-btns">
            <button type="button" className="btn btn-sm" onClick={() => setAgyConfirm(null)}>取消</button>
            <button type="button" className="btn btn-sm primary" onClick={() => void startAgySwitch(agyConfirm.targetEmail)}>确认切换</button>
          </div>
        </div>
      )
    }
    return null
  }

  const renderCard = (account: SubscriptionAccountView) => {
    const meta = PROVIDER_META[account.provider]
    const heading = formatAccountHeading(account, meta.label)
    const primaryName = heading || account.email || account.label
    const showDistinctEmail = !!account.email && account.email.trim().toLowerCase() !== primaryName.trim().toLowerCase()
    const busy = busyAccountId === account.id
    const agyEmail = account.provider === 'antigravity' && account.email ? account.email.trim().toLowerCase() : null
    const agyCurrent = !!agyEmail && agyOnline && agyEmail === agyEmailNorm
    const statusView = resolveAccountStatusView(account, alertTiers, agyCurrent)
    const matrix = account.provider === 'antigravity' && !!account.quota && usesQuotaMatrix(account.quota.windows)
    return (
      <article
        key={account.id}
        className={`qw-card${statusView.isErrorCard ? ' is-error' : ''}${agyCurrent ? ' is-current' : ''}`}
        style={{ '--hue': meta.hue } as React.CSSProperties}
      >
        <div className="qw-card-top">
          <ProviderIconBadge provider={account.provider} size="sm" className="qw-ico" />
          <div className="qw-card-badges">
            <span className="qw-provider">{meta.shortLabel}</span>
            {account.plan ? <span className="qw-chip qw-chip-plan">{account.plan}</span> : null}
            {agyCurrent ? <span className="qw-chip qw-chip-live">当前使用</span> : null}
            {statusView.statusTag ? (
              <span className={`qw-chip qw-chip-status is-${statusView.statusTone}`}>{statusView.statusTag}</span>
            ) : null}
          </div>
          <span className="qw-card-ops">
            <span className="qw-card-time" title={`${account.lastCheckedAt ? '上次检查时间' : '尚未检查'}${account.canRefreshToken ? ' · 凭证自动续期' : ''}`}>
              {account.lastCheckedAt ? fmtTime(account.lastCheckedAt) : '未检查'}
            </span>
            {agyEmail && !agyCurrent && agyAvailable ? (
              <button
                type="button"
                className="qw-mini-btn"
                title={`切换本机 agy CLI 到 ${account.email}`}
                disabled={agySwitching}
                onClick={() => setAgyConfirm({ targetEmail: account.email ?? null })}
              >
                切到此号
              </button>
            ) : null}
            <button
              type="button"
              className="qw-icon-btn"
              aria-label={`刷新 ${account.label}`}
              title="刷新该账号配额"
              disabled={busy || busyRefresh || busyScan}
              onClick={() => void refreshOne(account.id)}
            >
              <RefreshCw size={12} className={busy ? 'spin' : ''} aria-hidden="true" />
            </button>
          </span>
        </div>

        <div className="qw-card-id">
          <strong className="qw-name" title={account.sourcePath ?? account.label}>{primaryName}</strong>
          {showDistinctEmail ? <span className="qw-email-sub" title={account.email}>{account.email}</span> : null}
        </div>

        {matrix && account.quota ? (
          <QuotaMatrix windows={account.quota.windows} alertTiers={alertTiers} now={now} />
        ) : null}
        {account.quota && (account.quota.credits || (!matrix && account.quota.windows.length)) ? (
          <div className="qw-windows">
            {(matrix ? [] : account.quota.windows).map((w) => {
              const win = computeQuotaWindowView(w, alertTiers, now)
              const toneClass = win.tone || 'is-unknown'
              return (
                <div className="qw-win" key={w.id}>
                  <div className="qw-win-top">
                    <div className="qw-win-meta">
                      <span className="qw-win-label">{w.label}</span>
                      {win.alertTag ? (
                        <span className={`qw-win-alert is-${win.alertLevel}`}>{win.alertTag}</span>
                      ) : null}
                      {win.resetText ? (
                        <span className={`qw-win-reset${win.resetExpired ? ' is-expired' : ''}`} title={win.resetTooltip ?? undefined}>
                          <Clock size={10} aria-hidden="true" />
                          <span><ResetText text={win.resetText} /></span>
                        </span>
                      ) : null}
                    </div>
                    <span className={`qw-win-num ${toneClass}`} title={formatQuotaPercentText(w)}>{win.rem !== null ? <>{win.rem}<small>%</small></> : '未知'}</span>
                  </div>
                  <div className={`qw-bar${win.rem === 0 ? ' is-empty' : ''}${win.isUnknown ? ' is-unknown' : ''}${win.hasBoth ? ' is-split' : ''}`}>
                    <i
                      className={`qw-bar-rem ${win.tone}${win.remPct === 0 ? ' is-zero' : ''}${win.remPct > 0 && win.usedPct === 0 ? ' is-full' : ''}`}
                      style={{ width: `${win.remWidth}%` }}
                    />
                    {win.usedPct > 0 ? (
                      <span
                        className={`qw-bar-used${win.remPct === 0 ? ' is-full' : ''}`}
                        style={{ width: `${win.usedWidth}%` }}
                        aria-hidden="true"
                      />
                    ) : null}
                    {QUOTA_ALERT_LEVELS.map((level) => (
                      alertTiers[level].enabled ? (
                        <span
                          key={level}
                          className={`qw-bar-mark is-${level}`}
                          style={{ left: `${alertTiers[level].remainingPercent}%` }}
                          title={`${alertTiers[level].remainingPercent}%：剩余触达即分级提醒`}
                        />
                      ) : null
                    ))}
                  </div>
                  <div className="qw-win-split">
                    <span className={`qw-rem ${toneClass}`}>
                      <i aria-hidden="true" />
                      {win.rem !== null ? `剩余 ${win.rem}%` : '剩余 未知'}
                    </span>
                    <span className="qw-used">
                      <i aria-hidden="true" />
                      {win.used !== null ? `已用 ${win.used}%` : '已用 未知'}
                      {w.used !== undefined && w.limit !== undefined ? <small>({w.used}/{w.limit})</small> : null}
                    </span>
                  </div>
                </div>
              )
            })}
            {account.quota?.credits ? (
              <div className="qw-credits">
                <span>{account.quota.credits.label}</span>
                <strong>{account.quota.credits.remaining ?? (account.quota.credits.unlimited ? '不限额' : account.quota.credits.detail ?? '未知')}</strong>
                {account.quota.credits.remaining && account.quota.credits.detail ? <small>{account.quota.credits.detail}</small> : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {statusView.issueMessage ? (
          <div className="qw-card-err"><AlertTriangle size={11} aria-hidden="true" /> <span>{statusView.issueMessage}</span></div>
        ) : !account.quota ? (
          <div className="qw-card-idle">尚未拉取配额，点击刷新查看实时窗口。</div>
        ) : account.provider !== 'antigravity' && account.quota.windows.length === 0 && !account.quota.credits ? (
          <div className="qw-card-idle">账号已连通，暂无返回的配额窗口数据。</div>
        ) : null}
      </article>
    )
  }

  return (
    <div className="qw-root" data-quota-widget>
      <header className="qw-head">
        <span className="qw-brand" aria-hidden="true"><ShieldCheck size={12} /></span>
        <span className="qw-title">订阅配额</span>
        {urgentAccounts.length > 0 ? (
          <span className="qw-pill is-alarm">{urgentAccounts.length} 告急</span>
        ) : accountsLoaded && accounts.length > 0 ? (
          <span className="qw-pill is-ok">{accounts.length} 账号</span>
        ) : !accountsLoaded && !accountsError ? (
          <span className="qw-pill is-muted">读取中</span>
        ) : null}
        {accountsLoaded && accounts.length > 0 && (busyRefresh || freshnessText) ? (
          <span className="qw-head-sync">{busyRefresh ? '刷新中…' : freshnessText}</span>
        ) : null}
        <div className="qw-head-actions">
          <button
            type="button"
            className="qw-icon-btn"
            aria-label="刷新全部配额"
            title="刷新全部配额"
            disabled={!api || accounts.length === 0 || busyRefresh || busyScan}
            onClick={() => void refreshAll()}
          >
            <RefreshCw size={13} className={busyRefresh ? 'spin' : ''} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`qw-icon-btn${widgetState.pinned ? ' is-on' : ''}`}
            aria-label={widgetState.pinned ? '取消置顶' : '始终置顶'}
            aria-pressed={widgetState.pinned}
            title={widgetState.pinned ? '取消置顶' : '始终置顶'}
            onClick={togglePinned}
          >
            {widgetState.pinned ? <Pin size={13} aria-hidden="true" /> : <PinOff size={13} aria-hidden="true" />}
          </button>
          <button type="button" className="qw-icon-btn" aria-label="打开订阅管理页" title="打开订阅管理页" onClick={() => void quotaWidgetOpenUsageView()}>
            <ExternalLink size={13} aria-hidden="true" />
          </button>
          <button type="button" className="qw-icon-btn" aria-label="隐藏小窗" title="隐藏小窗" onClick={() => void quotaWidgetClose()}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </header>

      {notice && (
        <div className={`qw-notice${notice.tone === 'error' ? ' is-error' : ''}`} role="status" data-qw-notice>
          {notice.tone === 'error' ? <AlertTriangle size={12} aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />}
          <span className="qw-notice-text">{notice.text}</span>
          <button type="button" className="qw-icon-btn qw-notice-close" aria-label="关闭提示" onClick={() => setNotice(null)}>
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}

      {accountsLoaded && accountsError && (
        <div className="qw-notice is-error" role="status" data-qw-notice>
          <AlertTriangle size={12} aria-hidden="true" />
          <span className="qw-notice-text">读取更新失败：{accountsError}</span>
          <button type="button" className="qw-mini-btn" onClick={() => void loadAccounts()}>重试</button>
        </div>
      )}

      {agyAvailable && (
        <div className="qw-agy" data-qw-agy>
          <div className="qw-agy-row">
            <span className={`qw-agy-dot ${agyDotTone}`} aria-hidden="true" />
            <span className="qw-agy-label">agy</span>
            <span className={`qw-agy-email${agyOnline ? '' : ' is-off'}`} title={formatAgyStatusLine(agyStatus)}>{formatAgyStatusLine(agyStatus)}</span>
            <button
              type="button"
              className="qw-icon-btn"
              aria-label="刷新 agy 当前账号"
              title="刷新当前账号"
              disabled={agyRefreshing || agySwitching}
              onClick={() => void refreshAgyStatus()}
            >
              <RefreshCw size={11} className={agyRefreshing ? 'spin' : ''} aria-hidden="true" />
            </button>
            <button type="button" className="btn btn-sm qw-agy-switch" disabled={agySwitching} onClick={() => setAgyConfirm({ targetEmail: null })}>切号</button>
          </div>
          {renderAgyFlow()}
        </div>
      )}

      {providerCounts.length >= 2 && (
        <div className="qw-filters" role="group" aria-label="厂商筛选">
          <button type="button" aria-pressed={providerFilter === 'all'} className={`qw-filter${providerFilter === 'all' ? ' active' : ''}`} onClick={() => setProviderFilter('all')}>
            全部 ({accounts.length})
          </button>
          {providerCounts.map(([provider, count]) => (
            <button
              key={provider}
              type="button"
              className={`qw-filter is-provider${providerFilter === provider ? ' active' : ''}${urgentAccounts.some((account) => account.provider === provider) ? ' has-alert' : ''}`}
              style={{ '--hue': PROVIDER_META[provider].hue } as React.CSSProperties}
              title={`${PROVIDER_META[provider].label} · ${count} 个账号`}
              aria-pressed={providerFilter === provider}
              onClick={() => setProviderFilter(provider)}
            >
              <ProviderIconBadge provider={provider} size="sm" />
              <span className="qw-filter-text">{PROVIDER_META[provider].shortLabel} ({count})</span>
            </button>
          ))}
        </div>
      )}

      <div className="qw-body">
        {!accountsLoaded && accountsError ? (
          <div className="qw-empty is-error" data-qw-error role="alert">
            <AlertTriangle size={22} className="qw-empty-icon" aria-hidden="true" />
            <strong>订阅配额读取失败</strong>
            <span>{accountsError}</span>
            {api ? (
              <div className="qw-empty-btns">
                <button type="button" className="btn btn-sm" onClick={() => void loadAccounts()}>
                  <RefreshCw size={12} aria-hidden="true" /> 重试
                </button>
              </div>
            ) : null}
          </div>
        ) : !accountsLoaded ? (
          <div className="qw-empty is-loading" data-qw-loading role="status">
            <LoaderCircle size={20} className="qw-empty-icon spin" aria-hidden="true" />
            <strong>正在读取订阅配额…</strong>
            <span>正在加载已接入的订阅账号与配额窗口。</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="qw-empty" data-qw-empty>
            <ShieldCheck size={26} className="qw-empty-icon" aria-hidden="true" />
            <strong>暂未接入订阅账号</strong>
            <span>扫描本机 CLI 凭证，或在主窗订阅页完成 OAuth 登录后，这里实时显示 5 小时 / 周限额。</span>
            <div className="qw-empty-btns">
              <button type="button" className="btn btn-sm" disabled={busyScan || !api} onClick={() => void scanLocal()}>
                <FolderSearch size={12} className={busyScan ? 'spin' : ''} aria-hidden="true" /> 扫描本机
              </button>
              <button type="button" className="btn btn-sm primary" onClick={() => void quotaWidgetOpenUsageView()}>打开订阅页接入</button>
            </div>
          </div>
        ) : (
          <div className="qw-cards">
            {filtered.map((account) => renderCard(account))}
            {filtered.length === 0 && <div className="qw-empty"><ShieldCheck size={22} className="qw-empty-icon" aria-hidden="true" /><span>该厂商暂无在册账号。</span></div>}
          </div>
        )}
      </div>

      <footer className="qw-foot">
        <span className="qw-foot-left">
          <span
            className="qw-foot-tiers"
            title={`三档剩余预警（提醒/偏低/告急）：${formatAlertTiersBrief(alertTiers)}；剩余电量触达已启用档位时由主窗发送桌面通知`}
            data-qw-foot-tiers
          >
            预警 {formatAlertTiersBrief(alertTiers)}
          </span>
          <button type="button" className="qw-mini-btn" disabled={busyScan || !api} onClick={() => void scanLocal()}>
            <FolderSearch size={11} className={busyScan ? 'spin' : ''} aria-hidden="true" /> 扫描本机
          </button>
        </span>
        <span className="qw-foot-right">
          {widgetState.shortcutRegistered && widgetState.shortcut ? <kbd>{widgetState.shortcut}</kbd> : '托盘可呼出'}
        </span>
      </footer>
    </div>
  )
}
