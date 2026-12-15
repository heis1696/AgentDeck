import { useCallback, useEffect, useLayoutEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export type GitMenuItem =
  | { divider: true }
  | { label: string; action: () => void; disabled?: boolean; danger?: boolean; ai?: boolean; kbd?: string; title?: string }

interface MenuState {
  x: number
  y: number
  items: GitMenuItem[]
}

export function useGitMenu(busy = false): { open: (event: MouseEvent, items: GitMenuItem[]) => void; close: () => void; menu: ReactNode } {
  const [state, setState] = useState<MenuState | null>(null)
  useEffect(() => {
    if (busy) setState(null)
  }, [busy])
  const close = useCallback(() => setState(null), [])
  const menuRef = useInteractionLayer<HTMLDivElement>({
    open: state !== null,
    onClose: () => setState(null),
    kind: 'popover',
    name: 'git-context-menu',
    closeOnOutside: true
  })

  const open = useCallback((event: MouseEvent, items: GitMenuItem[]) => {
    event.preventDefault()
    event.stopPropagation()
    const anchor = event.currentTarget.getBoundingClientRect()
    setState({
      x: event.type === 'click' ? anchor.left : event.clientX,
      y: event.type === 'click' ? anchor.bottom : event.clientY,
      items
    })
  }, [])

  useLayoutEffect(() => {
    if (!state || !menuRef.current) return
    const element = menuRef.current
    const rect = element.getBoundingClientRect()
    const margin = 8
    element.style.left = `${Math.max(margin, Math.min(state.x, window.innerWidth - rect.width - margin))}px`
    element.style.top = `${Math.max(margin, Math.min(state.y, window.innerHeight - rect.height - margin))}px`
  }, [state, menuRef])

  useEffect(() => {
    if (!state) return
    const closeOnOutsideClick = (event: globalThis.MouseEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setState(null)
    }
    const closeOnScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      setState(null)
    }
    const closeOnResize = () => setState(null)
    document.addEventListener('click', closeOnOutsideClick, true)
    window.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', closeOnResize)
    return () => {
      document.removeEventListener('click', closeOnOutsideClick, true)
      window.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', closeOnResize)
    }
  }, [state !== null, menuRef])

  const menu = state ? createPortal(
    <div
      ref={menuRef}
      className="gw-ctx-menu open"
      role="menu"
      tabIndex={-1}
      style={{ position: 'fixed', left: state.x, top: state.y, minWidth: 'min(210px, calc(100vw - 16px))', maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', overflowY: 'auto' }}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        if (!buttons.length) return
        event.preventDefault()
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : event.key === 'ArrowDown' ? (index + 1) % buttons.length
            : (index <= 0 ? buttons.length - 1 : index - 1)
        buttons[next].focus()
      }}
    >
      {state.items.map((item, index) => 'divider' in item
        ? <div className="gw-ctx-divider" role="separator" key={index} />
        : <button
          type="button"
          role="menuitem"
          className={`gw-ctx-item${item.danger ? ' danger' : ''}${item.ai ? ' ai' : ''}`}
          disabled={item.disabled}
          title={item.title}
          key={index}
          onClick={() => { setState(null); item.action() }}
        ><span>{item.label}</span>{item.kbd && <span className="gw-ctx-kbd">{item.kbd}</span>}</button>)}
    </div>,
    document.body
  ) : null

  return { open, close, menu }
}
