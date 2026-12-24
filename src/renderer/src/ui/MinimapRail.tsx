/**
 * 左缘索引线（Issue 页回合索引与团队会议发言索引共用）：固定不随内容滚动的一组短线，
 * 悬停或聚焦出预览浮层，↑↓/Home/End 在线之间移动，点击跳转。
 * 样式在 styles.css / polish/detail.css / polish/chat-render.css 的 .chat-minimap*。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isComposingKey } from './interaction-center'

export function MinimapRail({ count, activeIndex, onNavigate, labelFor, renderPreview, ariaLabel, gapBefore }: {
  count: number
  activeIndex: number
  onNavigate: (index: number) => void
  labelFor: (index: number) => string
  renderPreview: (index: number) => ReactNode
  ariaLabel: string
  /** 某条线之前额外留出的像素（分组间距） */
  gapBefore?: (index: number) => number
}) {
  const railRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const hoveredRef = useRef(-1)
  const [railH, setRailH] = useState(0)
  const [hovered, setHovered] = useState(-1)
  const hasItems = count > 0

  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const measure = () => setRailH(rail.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(rail)
    return () => observer.disconnect()
    // 首条为空时轨道未挂载，内容出现后需重新挂上测量
  }, [hasItems])

  const gaps: number[] = []
  let gapTotal = 0
  for (let index = 0; index < count; index++) {
    gapTotal += index && gapBefore ? gapBefore(index) : 0
    gaps.push(gapTotal)
  }
  // 线距固定 10px，条目过多时压缩间距塞进轨道；线组整体垂直居中，数量增长时两端对称扩展
  const itemTop = (index: number) => {
    const pitch = count > 1 ? Math.min(10, Math.max(5, (railH - 40 - gapTotal) / (count - 1))) : 0
    return railH / 2 - (pitch * (count - 1) + gapTotal) / 2 + pitch * index + (gaps[index] ?? 0)
  }

  const enter = (index: number) => {
    hoveredRef.current = index
    setHovered(index)
    const pop = popRef.current
    const rail = railRef.current
    if (pop && rail) {
      // 与线条同高对齐，夹在轨道范围内
      pop.style.top = `${Math.max(18, Math.min(itemTop(index), rail.clientHeight - 34))}px`
    }
  }
  const leave = () => {
    hoveredRef.current = -1
    setHovered(-1)
  }

  if (!count) return null
  const preview = hovered >= 0 && hovered < count ? renderPreview(hovered) : null
  return (
    <div
      className="chat-minimap"
      data-count={count}
      ref={railRef}
      onMouseLeave={leave}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leave()
      }}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.chat-minimap-item'))
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0 || !buttons.length) return
        event.preventDefault()
        const next = event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }}
      role="navigation"
      aria-label={ariaLabel}
    >
      {Array.from({ length: count }, (_, index) => (
        <button
          key={index}
          type="button"
          className={`chat-minimap-item${index === activeIndex ? ' active' : ''}`}
          style={{ top: `${itemTop(index)}px` }}
          onMouseEnter={() => enter(index)}
          onFocus={() => enter(index)}
          onClick={() => onNavigate(index)}
          aria-label={labelFor(index)}
          aria-current={index === activeIndex ? 'true' : undefined}
        />
      ))}
      {preview && (
        <div ref={popRef} className="chat-minimap-pop" style={{ top: itemTop(hovered) }} role="tooltip">
          {preview}
        </div>
      )}
    </div>
  )
}
