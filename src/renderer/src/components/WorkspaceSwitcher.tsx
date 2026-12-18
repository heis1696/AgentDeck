import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ChevronDown, FolderOpen, FolderX, Plus, X } from 'lucide-react'
import { sharedPathKey } from '../../../shared/path-key'
import { useInteractionLayer } from '../hooks/useInteractionLayer'

/** 工作区切换器：下拉列出最近工作区，点击即切换新任务的默认目录。
 *  当前项判定按路径键折叠（与主进程路径等价判定同语义）：别名写法（大小写/分隔符
 *  差异）指向同一目录时照样高亮 current，不要求字面量全等。 */
export function WorkspaceSwitcher({ dir, recent, onChoose, onPick }: { dir: string; recent: string[]; onChoose: (dir: string) => void; onPick: () => void }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [menuLayout, setMenuLayout] = useState<CSSProperties | null>(null)
  // 统一浮层：外点关闭 + 最上层 Escape + 焦点归还（原自挂 window mousedown 已收敛）
  useInteractionLayer<HTMLDivElement>({ open, onClose: () => setOpen(false), kind: 'popover', name: 'workspace-switcher', closeOnOutside: true, autoFocus: false, layerRef: rootRef })

  // 视口锚定定位（与 AgentPicker 一致）：避免在快捷新建弹窗的 overflow 容器里被裁切或顶出滚动；
  // jsdom 无布局环境（trigger 宽高为 0）时保持 null，回退到正常 CSS 定位。
  useLayoutEffect(() => {
    if (!open) {
      setMenuLayout(null)
      return
    }
    const updateLayout = () => {
      const trigger = triggerRef.current?.getBoundingClientRect()
      if (!trigger || (trigger.width === 0 && trigger.height === 0)) {
        setMenuLayout(null)
        return
      }
      const edge = 12
      const width = Math.min(440, Math.max(trigger.width, 280), window.innerWidth - edge * 2)
      const left = Math.min(Math.max(edge, trigger.left), Math.max(edge, window.innerWidth - width - edge))
      const below = window.innerHeight - trigger.bottom - edge
      const above = trigger.top - edge
      const belowPlacement = below >= 200 || below >= above
      const maxHeight = Math.max(120, Math.min(340, (belowPlacement ? below : above) - 6))
      setMenuLayout({
        position: 'fixed',
        left,
        right: 'auto',
        width,
        maxHeight,
        ...(belowPlacement
          ? { top: trigger.bottom + 6, bottom: 'auto' }
          : { bottom: window.innerHeight - trigger.top + 6, top: 'auto' }),
        zIndex: 120
      })
    }
    updateLayout()
    rootRef.current?.querySelector<HTMLButtonElement>('[role=menuitem]')?.focus()
    window.addEventListener('resize', updateLayout)
    document.addEventListener('scroll', updateLayout, true)
    return () => {
      window.removeEventListener('resize', updateLayout)
      document.removeEventListener('scroll', updateLayout, true)
    }
  }, [open])

  const name = (d: string) => d.split(/[\\/]/).filter(Boolean).pop() ?? d
  const trimmedDir = (dir ?? '').trim()
  const isCurrent = (candidate: string) => !!trimmedDir && sharedPathKey(candidate) === sharedPathKey(trimmedDir)
  return (
    <div className="ws-switch" ref={rootRef} onKeyDown={(event) => {
      if (!open || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]'))
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      event.preventDefault()
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    }}>
      <button
        ref={triggerRef}
        className={`workspace-switcher${!trimmedDir ? ' is-unbound' : ' has-clear'}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={trimmedDir || '不分配工作区（点击可选择本地目录）'}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`workspace-glyph${!trimmedDir ? ' is-unbound' : ''}`}>
          {trimmedDir ? <FolderOpen size={14} /> : <FolderX size={14} />}
        </span>
        <span>
          <b>{trimmedDir ? name(trimmedDir) : '不分配工作区'}</b>
          <small>{trimmedDir || '不绑定本地目录 · 点击可选择工作区'}</small>
        </span>
        <ChevronDown size={14} className={`workspace-caret ${open ? 'flip' : ''}`} />
      </button>
      {trimmedDir && (
        <button
          type="button"
          className="ws-clear-btn"
          title="不分配工作区"
          aria-label="不分配工作区"
          onClick={() => { triggerRef.current?.focus(); onChoose(''); setOpen(false) }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
      {open && (
        <div className="ws-menu" role="menu" aria-label="切换工作区" style={menuLayout ?? undefined}>
          <button
            className={`ws-menu-item ws-menu-none ${!trimmedDir ? 'current' : ''}`}
            role="menuitem"
            type="button"
            aria-current={!trimmedDir ? 'true' : undefined}
            title="不分配工作区"
            onClick={() => { onChoose(''); setOpen(false) }}
          >
            <FolderX size={13} />
            <span className="ws-menu-name">不分配工作区</span>
            <small className="ws-menu-path">不绑定本地目录</small>
          </button>
          <div className="ws-menu-sep" />
          <div className="ws-menu-label">最近工作区</div>
          {recent.length === 0 && <div className="ws-menu-empty">还没有记录，先选一个目录</div>}
          {recent.map((d) => (
            <button key={d} className={`ws-menu-item ${isCurrent(d) ? 'current' : ''}`} role="menuitem" type="button" aria-current={isCurrent(d) ? 'true' : undefined} title={d} onClick={() => { onChoose(d); setOpen(false) }}>
              <FolderOpen size={13} />
              <span className="ws-menu-name">{name(d) || d}</span>
              <small className="ws-menu-path">{d}</small>
            </button>
          ))}
          <div className="ws-menu-sep" />
          <button className="ws-menu-item" role="menuitem" type="button" onClick={() => { onPick(); setOpen(false) }}>
            <Plus size={13} />
            <span className="ws-menu-name">选择其他目录…</span>
          </button>
        </div>
      )}
    </div>
  )
}
