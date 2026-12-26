import { useCallback, useEffect, useLayoutEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, Sparkles, type LucideIcon } from 'lucide-react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export type GitMenuItem =
  | { divider: true }
  | { heading: string }
  | {
    label: string
    action: () => void
    disabled?: boolean
    danger?: boolean
    ai?: boolean
    kbd?: string
    /** 默认作为悬停提示；菜单以 describe 打开时直接显示在名称下方 */
    title?: string
    icon?: LucideIcon
    /** 右侧的补充信息，例如 ↑1 或数量 */
    meta?: string
    /** 可勾选的选项传布尔值，普通操作不传 */
    checked?: boolean
  }

interface MenuState {
  x: number
  y: number
  items: GitMenuItem[]
  describe: boolean
}

export function useGitMenu(busy = false): { open: (event: MouseEvent, items: GitMenuItem[], options?: { describe?: boolean }) => void; close: () => void; menu: ReactNode } {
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

  const open = useCallback((event: MouseEvent, items: GitMenuItem[], options?: { describe?: boolean }) => {
    event.preventDefault()
    event.stopPropagation()
    const anchor = event.currentTarget.getBoundingClientRect()
    setState({
      x: event.type === 'click' ? anchor.left : event.clientX,
      y: event.type === 'click' ? anchor.bottom : event.clientY,
      items,
      describe: options?.describe === true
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
      className={`gw-ctx-menu open${state.describe ? ' is-described' : ''}`}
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
      {state.items.map((item, index) => {
        if ('divider' in item) return <div className="gw-ctx-divider" role="separator" key={index} />
        if ('heading' in item) return <div className="gw-ctx-heading" role="presentation" key={index}>{item.heading}</div>
        const Icon = item.checked ? Check : item.checked === false ? undefined : item.icon ?? (item.ai ? Sparkles : undefined)
        return <button
          type="button"
          role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={item.checked}
          className={`gw-ctx-item${item.danger ? ' danger' : ''}${item.ai ? ' ai' : ''}`}
          disabled={item.disabled}
          title={state.describe ? undefined : item.title}
          key={index}
          onClick={() => { setState(null); item.action() }}
        >
          <span className="gw-ctx-icon" aria-hidden="true">{Icon && <Icon size={15} strokeWidth={1.75} />}</span>
          <span className="gw-ctx-text">
            <span>{item.label}</span>
            {state.describe && item.title && <small>{item.title}</small>}
          </span>
          {item.meta && <span className="gw-ctx-meta">{item.meta}</span>}
          {item.kbd && <kbd className="gw-ctx-kbd">{item.kbd}</kbd>}
        </button>
      })}
    </div>,
    document.body
  ) : null

  return { open, close, menu }
}
