import { useLayoutEffect, useState, type RefObject } from 'react'

const GAP = 8
const NONE = { top: 0, bottom: 0 }

/** 网页画在界面之上，会盖住右上角的确认条和右下角的通知；它们出现时把网页区上下让开 */
export function useFloatingInsets(ref: RefObject<HTMLElement>, enabled: boolean): { top: number; bottom: number } {
  const [insets, setInsets] = useState(NONE)
  useLayoutEffect(() => {
    const area = ref.current?.parentElement
    const stack = document.querySelector('.floating-confirm-stack')
    const toasts = document.querySelector('.toast-host')
    if (!enabled || !area) return
    const update = () => {
      // 以工具栏下沿和整页下沿为准，不能量网页区自己：它会随让位而变
      const bar = area.querySelector('.ptb-bar')
      const top = bar ? bar.getBoundingClientRect().bottom : area.getBoundingClientRect().top
      const bottom = area.getBoundingClientRect().bottom
      const upper = stack?.getBoundingClientRect()
      const lower = toasts?.getBoundingClientRect()
      const next = {
        top: upper?.height ? Math.max(0, Math.ceil(upper.bottom + GAP - top)) : 0,
        bottom: lower?.height ? Math.max(0, Math.ceil(bottom - lower.top + GAP)) : 0
      }
      setInsets((current) => current.top === next.top && current.bottom === next.bottom ? current : next)
    }
    const observer = new ResizeObserver(update)
    for (const element of [stack, toasts, area]) if (element) observer.observe(element)
    update()
    return () => observer.disconnect()
  }, [ref, enabled])
  return enabled ? insets : NONE
}
