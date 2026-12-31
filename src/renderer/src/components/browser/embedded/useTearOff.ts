import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'

/** 移动超过这个距离才算拖动，否则仍是点击标签 */
const START = 6
/** 离开标签条这么远后松手，才弹成独立窗口 */
const TEAR = 40

export type TearState = 'idle' | 'dragging' | 'ready'

/** 把一个标签往外拖，松手后弹成独立窗口；拖回标签条或按 Esc 取消 */
export function useTearOff(ref: RefObject<HTMLElement>, enabled: boolean, onTear: (tabId: string) => void) {
  const [state, setState] = useState<TearState>('idle')
  const stop = useRef<(() => void) | null>(null)
  const latest = useRef(onTear)
  latest.current = onTear

  useEffect(() => () => stop.current?.(), [])

  const onPointerDown = (down: ReactPointerEvent<HTMLElement>) => {
    const strip = ref.current
    const target = down.target as Element
    const tabId = target.closest<HTMLElement>('[data-ptb-tab]')?.dataset.ptbTab
    if (!enabled || !strip || !tabId || down.button !== 0 || target.closest('.ptb-ico')) return
    stop.current?.()
    let moved = false
    const outside = (event: PointerEvent): boolean => {
      const rect = strip.getBoundingClientRect()
      return event.clientY < rect.top - TEAR || event.clientY > rect.bottom + TEAR
        || event.clientX < rect.left - TEAR || event.clientX > rect.right + TEAR
    }
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return
      if (!moved) {
        if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < START) return
        moved = true
        // 开始拖动才捕获：提前捕获会让标签收不到点击
        strip.setPointerCapture(event.pointerId)
      }
      setState(outside(event) ? 'ready' : 'dragging')
    }
    const onUp = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return
      const tear = moved && outside(event)
      end()
      if (tear) latest.current(tabId)
    }
    const onKey = (event: KeyboardEvent) => {
      if (!moved || event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      end()
    }
    // 换成标签条捕获时，原来的目标也会收到这个事件，只认标签条自己的
    const onLost = (event: PointerEvent) => { if (event.target === strip) end() }
    const end = () => {
      stop.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('lostpointercapture', onLost)
      window.removeEventListener('blur', end)
      window.removeEventListener('keydown', onKey, true)
      setState('idle')
    }
    stop.current = end
    // 监听整个窗口：鼠标甩得快时，第一次移动就可能已经离开标签条
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', end)
    window.addEventListener('lostpointercapture', onLost)
    window.addEventListener('blur', end)
    window.addEventListener('keydown', onKey, true)
  }

  return { state, onPointerDown }
}
