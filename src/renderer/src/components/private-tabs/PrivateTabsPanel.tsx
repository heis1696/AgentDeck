import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { PanelRight } from 'lucide-react'
import { ui } from '../../ui/interaction-center'
import { PrivateTabsPane } from './PrivateTabsPane'
import { getPrivateTabsApi, hidePrivateTabsPanel, isPanelVisible, togglePrivateTabsPanel, usePrivateTabs } from './private-tabs-store'

const WIDTH_KEY = 'agentdeck:private-tabs-width'
const DEFAULT_WIDTH = 480
const MIN_WIDTH = 320
const STEP = 16

const maxWidth = (): number => Math.floor(window.innerWidth * 0.7)
/** 窗口很窄时以 70% 上限为准 */
const clampWidth = (width: number): number => Math.min(maxWidth(), Math.max(MIN_WIDTH, Math.round(width)))
function savedWidth(): number {
  const value = Number(localStorage.getItem(WIDTH_KEY))
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WIDTH
}
const openBrowserPage = () => ui.navigate('private-browser')

/** 全局侧栏外壳：主区右边的一列，与当前页面无关 */
export function PrivateTabsPanel() {
  return usePrivateTabs(isPanelVisible) ? <Panel /> : null
}

function Panel() {
  // 保留用户想要的宽度，窗口变窄只影响显示值，变宽后自动恢复
  const [wanted, setWanted] = useState(savedWidth)
  const [, setWindowWidth] = useState(() => window.innerWidth)
  const [resizing, setResizing] = useState(false)
  const drag = useRef<{ x: number; width: number; next: number } | null>(null)
  const width = clampWidth(wanted)

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 通知和右上角提示据此让到侧栏左边，不被网页盖住
  useLayoutEffect(() => { document.documentElement.style.setProperty('--ptb-width', `${width}px`) }, [width])
  useLayoutEffect(() => () => { document.documentElement.style.removeProperty('--ptb-width') }, [])

  const save = useCallback((next: number) => {
    const value = clampWidth(next)
    setWanted(value)
    localStorage.setItem(WIDTH_KEY, String(value))
  }, [])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, width, next: width }
    setResizing(true)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current.next = clampWidth(drag.current.width + drag.current.x - event.clientX)
    setWanted(drag.current.next)
  }
  const endDrag = () => {
    const current = drag.current
    if (!current) return
    drag.current = null
    setResizing(false)
    // 只点一下不改宽度，免得把临时收窄的值存成用户偏好
    if (current.next !== current.width) save(current.next)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    save(width + (event.key === 'ArrowLeft' ? STEP : -STEP))
  }
  const hide = () => {
    hidePrivateTabsPanel()
    document.querySelector<HTMLElement>('[data-private-tabs-toggle]')?.focus()
  }

  return <aside className="ptb" aria-label="无痕侧栏" style={{ width }}>
    <div className={`ptb-split${resizing ? ' is-active' : ''}`} role="separator" tabIndex={0} aria-orientation="vertical" aria-label="调整侧栏宽度"
      aria-valuenow={width} aria-valuemin={Math.min(MIN_WIDTH, maxWidth())} aria-valuemax={maxWidth()}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
      onDoubleClick={() => save(DEFAULT_WIDTH)} onKeyDown={onKeyDown} />
    <PrivateTabsPane host="panel" resizing={resizing} onHide={hide} onOpenBrowserPage={openBrowserPage} />
  </aside>
}

/** 导航栏底部的开关 */
export function PrivateTabsRailButton() {
  const open = usePrivateTabs(isPanelVisible)
  const popped = usePrivateTabs((state) => state.snapshot?.host === 'window')
  const pages = usePrivateTabs((state) => state.snapshot?.tabs.filter((tab) => tab.url).length ?? 0)
  if (!getPrivateTabsApi()) return null
  const background = !open && !popped && pages > 0
  const title = open ? '收起无痕侧栏' : popped ? '收回无痕侧栏' : background ? `打开无痕侧栏（有 ${pages} 个网页在后台）` : '打开无痕侧栏'
  return <button type="button" className={`rail-widget-btn${open ? ' is-active' : ''}`} onClick={togglePrivateTabsPanel}
    title={title} aria-label="无痕侧栏" aria-pressed={open} data-private-tabs-toggle>
    <PanelRight size={16} aria-hidden="true" />
    {background && <span className="rail-widget-dot ptb-rail-dot" aria-hidden="true" />}
  </button>
}
