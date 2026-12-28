// 工具栏「余量预警」三档剩余百分比配置控件与草稿校验逻辑。

import { useRef, useState } from 'react'
import { Bell } from 'lucide-react'
import { useInteractionLayer } from '../../../hooks/useInteractionLayer'
import { QUOTA_ALERT_LEVELS, cloneDefaultQuotaAlertTiers } from '../../../../../shared/subscriptions'
import type { QuotaAlertLevel, QuotaAlertTiers } from '../../../../../shared/subscriptions'

/** 三档预警的展示名与语义标签（胶囊 / Popover / 刻度线 title 共用） */
export const TIER_NAMES: Record<QuotaAlertLevel, string> = { tier1: '第一档', tier2: '第二档', tier3: '第三档' }

export const TIER_TAGS: Record<QuotaAlertLevel, string> = { tier1: '提醒', tier2: '偏低', tier3: '告急' }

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
