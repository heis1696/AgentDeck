// 网页由主进程画在界面之上，这里负责告诉它画在哪、什么时候让开。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { EmbeddedBrowserApi, EmbeddedViewBounds } from '../../../../../shared/browser/embedded'
import { interactionLayers } from '../../../ui/interaction-layer'

/** 截图迟迟不回来时直接隐藏，不能让网页一直挡着浮层 */
const CAPTURE_TIMEOUT = 400
/** 浮层关闭后截图多留一会儿，等网页重新显示，避免闪一下底色 */
const SHOT_LINGER = 120
/** 任务详情的右侧抽屉也登记在层栈里，但它停靠在主区内常驻打开，盖不到浏览器 */
const DOCKED_LAYERS: ReadonlySet<string> = new Set(['right-drawer', 'pin-note-edit'])

const overlayOpen = (): boolean => interactionLayers.hasOpen()
  && (interactionLayers.topModal() !== null || !DOCKED_LAYERS.has(interactionLayers.topName() ?? ''))

const sameBounds = (a: EmbeddedViewBounds | null | undefined, b: EmbeddedViewBounds | null): boolean =>
  a === b || Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)

function measure(element: HTMLElement): EmbeddedViewBounds | null {
  const rect = element.getBoundingClientRect()
  // 先取整边线再算宽高，避免小数坐标在边缘留缝
  const x = Math.max(0, Math.round(rect.left))
  const y = Math.max(0, Math.round(rect.top))
  const width = Math.round(rect.right) - x
  const height = Math.round(rect.bottom) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/**
 * @param active 当前标签有网页可显示，且没有被拖动、清除等状态压住
 * @returns 浮层打开时垫底的截图
 */
export function useEmbeddedWebArea(api: EmbeddedBrowserApi | undefined, ref: RefObject<HTMLElement>, tabId: string | undefined, active: boolean): string | null {
  const overlay = useSyncExternalStore(interactionLayers.subscribe, overlayOpen)
  const [covered, setCovered] = useState(false)
  const [shot, setShot] = useState<{ tabId: string | undefined; image: string } | null>(null)
  const handled = useRef(false)

  useLayoutEffect(() => {
    if (!overlay) {
      handled.current = false
      setCovered(false)
      const timer = window.setTimeout(() => setShot(null), SHOT_LINGER)
      return () => window.clearTimeout(timer)
    }
    // 浮层打开期间换了标签或页面状态：手上的截图已经对不上，直接隐藏
    if (handled.current || !active || !api) {
      handled.current = true
      setShot(null)
      setCovered(true)
      return
    }
    handled.current = true
    let live = true
    let frame = 0
    const finish = (image: string | null) => {
      if (!live) return
      live = false
      window.clearTimeout(timer)
      setShot(image ? { tabId, image } : null)
      // 等截图画出来再隐藏网页
      if (image) frame = requestAnimationFrame(() => setCovered(true))
      else setCovered(true)
    }
    const timer = window.setTimeout(() => finish(null), CAPTURE_TIMEOUT)
    api.capture().then(finish, () => finish(null))
    return () => {
      live = false
      window.clearTimeout(timer)
      cancelAnimationFrame(frame)
    }
  }, [api, overlay, tabId, active])

  const last = useRef<EmbeddedViewBounds | null | undefined>(undefined)
  const send = useCallback((bounds: EmbeddedViewBounds | null) => {
    if (!api || sameBounds(last.current, bounds)) return
    last.current = bounds
    api.setBounds(bounds).catch(() => { if (last.current === bounds) last.current = undefined })
  }, [api])

  const visible = active && !(overlay && covered)
  useLayoutEffect(() => {
    const element = ref.current
    if (!visible || !element) { send(null); return }
    let frame = 0
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; send(measure(element)) })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      cancelAnimationFrame(frame)
    }
  }, [ref, send, visible])
  useEffect(() => () => send(null), [send])

  return active && shot && shot.tabId === tabId ? shot.image : null
}
