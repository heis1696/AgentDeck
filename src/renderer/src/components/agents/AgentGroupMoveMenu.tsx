import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Check, FolderInput, Plus } from 'lucide-react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isComposingKey } from '../../ui/interaction-center'
import type { AgentGroupItem } from './AgentGroupFilterBar'

export interface AgentGroupMoveMenuProps {
  agentName: string
  currentGroupId?: string
  groups: AgentGroupItem[]
  disabled?: boolean
  onMoveToGroup: (targetGroupId: string | undefined) => void
  onOpenManager: () => void
}

export function AgentGroupMoveMenu({
  agentName,
  currentGroupId,
  groups,
  disabled = false,
  onMoveToGroup,
  onOpenManager
}: AgentGroupMoveMenuProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const firstItemRef = useRef<HTMLButtonElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  const isOpen = open && !disabled && groups.length > 0

  useInteractionLayer<HTMLDivElement>({
    open: isOpen,
    onClose: () => setOpen(false),
    kind: 'popover',
    name: 'agent-group-move-menu',
    closeOnOutside: true,
    layerRef: wrapRef,
    initialFocusRef: firstItemRef,
    restoreFocusRef: triggerRef
  })

  const sortedGroups = useMemo(
    () => [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt),
    [groups]
  )

  if (groups.length === 0) return null

  const focusableItems = (): HTMLButtonElement[] =>
    itemRefs.current.filter(
      (node): node is HTMLButtonElement => node !== null && node.isConnected && !node.disabled
    )

  const moveFocus = (from: HTMLButtonElement | null, delta: number) => {
    const nodes = focusableItems()
    if (!nodes.length) return
    const index = from ? nodes.indexOf(from) : -1
    const next = index < 0 ? (delta > 0 ? 0 : nodes.length - 1) : (index + delta + nodes.length) % nodes.length
    nodes[next]?.focus()
  }

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    const target = event.target as HTMLButtonElement
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(target, event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const nodes = focusableItems()
      const node = event.key === 'Home' ? nodes[0] : nodes[nodes.length - 1]
      node?.focus()
    }
  }

  const isUngrouped = !currentGroupId
  const ungroupedIndex = sortedGroups.length
  const manageIndex = sortedGroups.length + 1

  return (
    <div
      ref={wrapRef}
      className="tm-move-wrap"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`tm-act ${isOpen ? 'is-open' : ''}`}
        title="移动到分组"
        aria-label={`移动 ${agentName} 到分组`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <FolderInput size={13} aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          className="tm-move-menu"
          role="menu"
          aria-label={`移动 ${agentName} 到分组`}
          onKeyDown={onMenuKeyDown}
        >
          <div className="tm-move-menu-title">移动到自定义分组</div>

          {sortedGroups.map((g, index) => {
            const selected = currentGroupId === g.id
            return (
              <button
                key={g.id}
                ref={(node) => {
                  itemRefs.current[index] = node
                  if (index === 0) firstItemRef.current = node
                }}
                type="button"
                role="menuitem"
                className={`tm-move-item ${selected ? 'is-selected' : ''}`}
                onClick={() => {
                  setOpen(false)
                  if (!selected) onMoveToGroup(g.id)
                }}
              >
                <span className="tm-move-item-left">
                  <span className="tm-group-dot" style={{ background: g.color }} aria-hidden="true" />
                  <span className="tm-move-item-name">{g.name}</span>
                </span>
                {selected && <Check size={13} aria-hidden="true" />}
              </button>
            )
          })}

          <div className="tm-move-divider" role="separator" />

          <button
            ref={(node) => {
              itemRefs.current[ungroupedIndex] = node
            }}
            type="button"
            role="menuitem"
            className={`tm-move-item ${isUngrouped ? 'is-selected' : ''}`}
            onClick={() => {
              setOpen(false)
              if (!isUngrouped) onMoveToGroup(undefined)
            }}
          >
            <span className="tm-move-item-left">
              <span className="tm-group-dot is-ungrouped" aria-hidden="true" />
              <span className="tm-move-item-name">移出分组（未分组）</span>
            </span>
            {isUngrouped && <Check size={13} aria-hidden="true" />}
          </button>

          <button
            ref={(node) => {
              itemRefs.current[manageIndex] = node
            }}
            type="button"
            role="menuitem"
            className="tm-move-item"
            onClick={() => {
              setOpen(false)
              onOpenManager()
            }}
          >
            <span className="tm-move-item-left">
              <Plus size={12} aria-hidden="true" />
              <span className="tm-move-item-name">管理分组…</span>
            </span>
          </button>
        </div>
      )}
    </div>
  )
}
