import { useEffect } from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react'
import { ui, type ToastKind } from './interaction-center'
import { useInteractionSelector } from '../hooks/useInteraction'

export type { ToastKind }

/**
 * 兼容转发：命令式推送改由交互中心托管。
 * 宿主挂载前的推送会排队（不再丢），宿主卸载时中心清掉全部定时器。
 */
export const toast = {
  info: (text: string) => ui.toast.info(text),
  success: (text: string) => ui.toast.success(text),
  warn: (text: string) => ui.toast.warn(text),
  error: (text: string) => ui.toast.error(text)
}

const ICON: Record<ToastKind, LucideIcon> = { info: Info, success: CircleCheck, warn: TriangleAlert, error: CircleAlert }

async function copyToast(text: string) {
  try { await navigator.clipboard.writeText(text) }
  catch { ui.toast.error('复制失败') }
}

/** Toast 宿主：挂一次在 App 根部；条目与定时器都由交互中心托管 */
export function ToastHost() {
  const items = useInteractionSelector((state) => state.toasts)

  useEffect(() => {
    ui.toast.attach()
    return () => ui.toast.detach()
  }, [])

  return (
    <div className="toast-host">
      {items.map((t) => {
        const Icon = ICON[t.kind]
        return <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => {
          if (!window.getSelection()?.toString()) ui.toast.dismiss(t.id)
        }}>
          <span className="toast-icon"><Icon size={16} aria-hidden="true" /></span>
          <span className="toast-text">{t.text}</span>
          {(t.kind === 'error' || t.kind === 'warn') && <span className="toast-actions">
            <button type="button" className="toast-action" aria-label="复制通知" onClick={event => {
              event.stopPropagation(); void copyToast(t.text)
            }}>复制</button>
            <button type="button" className="toast-action" aria-label="关闭通知" onClick={event => {
              event.stopPropagation(); ui.toast.dismiss(t.id)
            }}><X size={13} aria-hidden="true" /></button>
          </span>}
        </div>
      })}
    </div>
  )
}
