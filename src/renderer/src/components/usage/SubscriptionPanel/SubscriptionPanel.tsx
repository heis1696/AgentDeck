// 订阅账号配额与 API 预设管理主面板组件。

import { QuotaMatrix, usesQuotaMatrix } from '../QuotaMatrix'
import { QuotaTrendHint } from '../QuotaTrendHint'
import { SubscriptionOverview } from '../SubscriptionOverview'
import { useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AlertTriangle, ArrowLeftRight, CheckCircle2, ChevronDown, ChevronsDownUp, ChevronsUpDown, Clock, Edit3, FolderSearch, KeyRound, Link2, LoaderCircle, Plus, RefreshCw, ShieldCheck, Trash2, UserPlus, Wifi } from 'lucide-react'
import { fmtTime } from '../../../api'
import { QUOTA_ALERT_LEVELS } from '../../../../../shared/subscriptions'
import type { SubscriptionProvider } from '../../../../../shared/subscriptions'
import { API_KEY_PROVIDERS, PROVIDER_META, PROVIDER_ORDER, SOURCE_LABELS, formatAccountHeading, formatAgyStatusLine, formatQuotaPercentText, groupAccountsByProvider, hasValidResetTimestamp, loadCollapsedProviders, maskSecret, saveCollapsedProviders, summarizeProviderGroup } from '../subscriptionMeta'
import { ProviderIconBadge, ResetText, computeQuotaWindowView, resolveAccountStatusView, useQuotaClockNow } from '../subscriptionVisuals'
import type { SubscriptionMonitorState } from './useSubscriptionMonitor'
import { TIER_NAMES, TIER_TAGS, AlertTiersControl } from './AlertTiersControl'

export function SubscriptionPanel({ state, extraActions, standalone = false }: { state: SubscriptionMonitorState; extraActions?: ReactNode; standalone?: boolean }) {
  const [collapsedProviders, setCollapsedProviders] = useState<Set<SubscriptionProvider>>(() => loadCollapsedProviders())
  const { tab, setTab, accounts, presets, probes } = state
  const groups = useMemo(() => groupAccountsByProvider(accounts), [accounts])
  const hasResetDeadline = useMemo(() => hasValidResetTimestamp(accounts), [accounts])
  const now = useQuotaClockNow(state.available && tab === 'quotas' && hasResetDeadline, accounts)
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
            <SubscriptionOverview accounts={accounts} groups={groups} alertTiers={state.alertTiers} onSelect={revealProvider} now={now} />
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
                                <QuotaMatrix windows={acc.quota.windows} alertTiers={state.alertTiers} now={now} />
                              ) : null}
                              {acc.quota && (acc.quota.credits || !(acc.provider === 'antigravity' && usesQuotaMatrix(acc.quota.windows))) ? (
                                <div className="us-sub-windows">
                                  {(acc.provider === 'antigravity' && usesQuotaMatrix(acc.quota.windows) ? [] : acc.quota.windows).map((w) => {
                                    const win = computeQuotaWindowView(w, state.alertTiers, now)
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
                                        <QuotaTrendHint window={w} now={now} />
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
