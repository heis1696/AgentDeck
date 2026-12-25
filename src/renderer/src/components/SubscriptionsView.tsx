import { useEffect, useState } from 'react'
import { PictureInPicture2, ShieldCheck } from 'lucide-react'
import { quotaWidgetGetState, quotaWidgetSupported, quotaWidgetToggle, subscribeQuotaWidgetState } from '../api'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import { SubscriptionModals, SubscriptionPanel, useSubscriptionMonitor } from './usage/SubscriptionPanel'

/**
 * 订阅管理独立一级视图：
 * - 页头承载「订阅账号 / API 预设」分段切签与「快捷小窗」开关，保持单行 72px 共享页头契约；
 * - 主体按服务商分组折叠展示各官方订阅配额、余额与对应 CLI 账号切换入口（如 agy CLI）。
 */
export function SubscriptionsView() {
  const subscriptionMonitor = useSubscriptionMonitor()
  const widgetSupported = quotaWidgetSupported()
  const [widgetOpen, setWidgetOpen] = useState(false)

  useEffect(() => {
    if (!widgetSupported) return
    void quotaWidgetGetState().then((state) => setWidgetOpen(state.open)).catch(() => {})
    return subscribeQuotaWidgetState((state) => setWidgetOpen(state.open))
  }, [widgetSupported])

  const { tab, setTab, accounts, accountsLoaded, presets, presetsLoaded } = subscriptionMonitor

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      setTab(tab === 'quotas' ? 'presets' : 'quotas')
    }
  }

  return (
    <div className="psh-page">
      <PageHeader
        title="订阅"
        icon={<ShieldCheck size={16} />}
        actions={
          <div className="us-sub-page-actions">
            {subscriptionMonitor.available ? (
              <div className="us-sub-tabs" role="tablist" aria-label="订阅视图切换" onKeyDown={handleTabKeyDown}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'quotas'}
                  className={tab === 'quotas' ? 'active' : ''}
                  onClick={() => setTab('quotas')}
                >
                  <span>订阅账号</span>
                  {accountsLoaded ? <span className="us-sub-tab-count">{accounts.length}</span> : null}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'presets'}
                  className={tab === 'presets' ? 'active' : ''}
                  onClick={() => setTab('presets')}
                >
                  <span>API 预设</span>
                  {presetsLoaded ? <span className="us-sub-tab-count">{presets.length}</span> : null}
                </button>
              </div>
            ) : null}
            {widgetSupported ? (
              <button
                type="button"
                className={`btn us-widget-btn${widgetOpen ? ' is-active' : ''}`}
                onClick={() => void quotaWidgetToggle()}
                title={widgetOpen ? '隐藏订阅配额小窗' : '打开订阅配额悬浮小窗'}
                aria-label="订阅配额小窗"
                aria-pressed={widgetOpen}
              >
                <PictureInPicture2 size={14} aria-hidden="true" /> 快捷小窗
                {widgetOpen && <span className="us-widget-btn-dot" aria-hidden="true" />}
              </button>
            ) : null}
          </div>
        }
      />
      <div className="psh-body">
        {subscriptionMonitor.available ? (
          <SubscriptionPanel state={subscriptionMonitor} standalone />
        ) : (
          <EmptyState
            icon={ShieldCheck}
            title="订阅监控暂不可用"
            description="当前运行环境未挂载订阅配额接口。"
          />
        )}
      </div>
      <SubscriptionModals state={subscriptionMonitor} />
    </div>
  )
}
