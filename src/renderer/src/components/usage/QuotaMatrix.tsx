import type { QuotaAlertTiers, QuotaWindow } from '../../../../shared/subscriptions'
import { formatQuotaPercentText } from './subscriptionMeta'
import { ResetText, computeQuotaWindowView } from './subscriptionVisuals'
import { QuotaTrendHint } from './QuotaTrendHint'

type Slot = 'gemini-5h' | 'gemini-weekly' | '3p-5h' | '3p-weekly'

/** Prefer stable bucket IDs; only classify labels that explicitly identify both model and period. */
function slotFor(w: QuotaWindow): Slot | null {
  const id = w.id.toLowerCase()
  if (id === 'gemini-5h' || id === 'gemini-weekly' || id === '3p-5h' || id === '3p-weekly') return id
  const text = `${w.id} ${w.label}`.toLowerCase()
  const model = /(?:3p|claude|gpt)/.test(text) ? '3p' : /gemini/.test(text) ? 'gemini' : null
  const period = /(?:5h|five[ -]hour|5[ -]hour|5\s*小时)/.test(text) ? '5h' : /(?:weekly|week|周)/.test(text) ? 'weekly' : null
  return model && period ? `${model}-${period}` as Slot : null
}

const SLOT_LABELS: Record<Slot, string> = {
  'gemini-5h': 'Gemini · 5 小时',
  'gemini-weekly': 'Gemini · 周额度',
  '3p-5h': 'Claude / GPT · 5 小时',
  '3p-weekly': 'Claude / GPT · 周额度'
}

/** 总览用的窗口短名：Antigravity 的英文长标签归一成中文，其余沿用原标签 */
export function quotaWindowShortLabel(w: QuotaWindow): string {
  const slot = slotFor(w)
  return slot ? SLOT_LABELS[slot] : w.label
}

// 旧账号可能只提供每日额度等独立窗口，沿用包含预警刻度的通用展示。
export function usesQuotaMatrix(windows: QuotaWindow[]) {
  return !windows.length || windows.some(w => slotFor(w) !== null)
}

export function QuotaMatrix({ windows, alertTiers, now }: { windows: QuotaWindow[]; alertTiers: QuotaAlertTiers; now?: number }) {
  const slots = new Map<Slot, QuotaWindow>()
  const extras: QuotaWindow[] = []
  for (const w of windows) {
    const slot = slotFor(w)
    if (slot && !slots.has(slot)) slots.set(slot, w)
    else extras.push(w)
  }
  const cell = (window: QuotaWindow | undefined, key: string) => {
    if (!window) return null
    const view = computeQuotaWindowView(window, alertTiers, now)
    const description = [window.label, formatQuotaPercentText(window), view.alertTag, view.resetTooltip].filter(Boolean).join(' · ')
    return (
      <div className="quota-matrix-cell" key={key} title={description} aria-label={description}>
        <strong className={view.tone}>{view.rem === null ? '未知' : view.rem + '%'}</strong>
        {view.alertTag && <span className={'quota-matrix-alert ' + view.tone}>{view.alertTag}</span>}
        {view.rem !== null && (
          <span className="quota-matrix-track" aria-hidden="true">
            <i className={view.tone} style={{ width: view.remPct + '%' }} />
          </span>
        )}
        {view.resetText && <small title={view.resetTooltip ?? undefined}><ResetText text={view.resetText} /></small>}
        {window.used !== undefined && window.limit !== undefined && (
          <small>{window.used}/{window.limit}{window.unit ? ' ' + window.unit : ''}</small>
        )}
        <QuotaTrendHint window={window} now={now} />
      </div>
    )
  }

  return (
    <div className="quota-matrix-wrap">
      {slots.size === 4 ? (
        <div className="quota-matrix" role="group" aria-label="模型剩余额度">
          <span className="quota-matrix-heading">模型</span>
          <span className="quota-matrix-heading">5 小时剩余</span>
          <span className="quota-matrix-heading">本周剩余</span>
          <strong>Gemini</strong>
          {cell(slots.get('gemini-5h'), 'gemini-5h')}
          {cell(slots.get('gemini-weekly'), 'gemini-weekly')}
          <strong>Claude / GPT</strong>
          {cell(slots.get('3p-5h'), '3p-5h')}
          {cell(slots.get('3p-weekly'), '3p-weekly')}
        </div>
      ) : [...slots].map(([slot, window]) => (
        <div className="quota-matrix-extra" key={slot}>
          <strong title={window.label}>{SLOT_LABELS[slot]}剩余</strong>
          {cell(window, slot)}
        </div>
      ))}
      {extras.map((w, index) => (
        <div className="quota-matrix-extra" key={w.id + '-' + index}>
          <span title={w.label}>{w.label}</span>
          {cell(w, w.id)}
        </div>
      ))}
      {!windows.length && <small className="quota-matrix-note">暂无额度数据</small>}
    </div>
  )
}
