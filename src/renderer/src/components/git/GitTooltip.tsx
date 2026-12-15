import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface Props {
  title: string
  desc?: string
  children: ReactNode
  className?: string
  delayMs?: number
}

/** 视口防裁切悬浮提示（Portal 渲染，支持禁用子按钮，深浅双主题自适应） */
export function GitTooltip({ title, desc, children, className, delayMs = 160 }: Props) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const anchorRef = useRef<HTMLSpanElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const tipId = useId()

  const clear = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }

  const hide = () => {
    clear()
    setOpen(false)
  }

  const show = () => {
    if (!title && !desc) return
    clear()
    timerRef.current = window.setTimeout(() => {
      const rect = anchorRef.current?.getBoundingClientRect()
      if (!rect) return
      setPos({ left: rect.left, top: rect.bottom + 8 })
      setOpen(true)
    }, delayMs)
  }

  useEffect(() => () => clear(), [])

  useEffect(() => {
    if (!open) return
    const dismiss = () => setOpen(false)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !tipRef.current) return
    const anchor = anchorRef.current.getBoundingClientRect()
    const tip = tipRef.current.getBoundingClientRect()
    const margin = 8
    const width = tip.width || 240
    const height = tip.height || 56
    const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin))
    const fitsBelow = anchor.bottom + 8 + height <= window.innerHeight - margin
    const top = fitsBelow ? anchor.bottom + 8 : Math.max(margin, anchor.top - height - 8)
    setPos({ left, top })
  }, [open, title, desc])

  return (
    <span
      ref={anchorRef}
      className={className ? `gw-tip-wrap ${className}` : 'gw-tip-wrap'}
      aria-describedby={open ? tipId : undefined}
      onMouseEnter={show}
      onMouseLeave={hide}
      onPointerDown={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className="gw-tooltip"
          style={{ left: pos.left, top: pos.top }}
        >
          <div className="gw-tooltip-title">{title}</div>
          {desc && <div className="gw-tooltip-desc">{desc}</div>}
        </div>,
        document.body
      )}
    </span>
  )
}
