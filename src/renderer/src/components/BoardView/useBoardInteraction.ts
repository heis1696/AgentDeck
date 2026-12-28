// 卡片交互状态：右键菜单浮层（统一交互层 + 失焦兜底）、拖拽落点与母单子单列表展开。
import { useEffect, useRef, useState } from 'react'
import type { IssueStatus } from '../../../../shared/types'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

/** 卡片交互状态：菜单坐标、拖拽落点高亮、子单折叠列表，浮层行为交给 useInteractionLayer。 */
export function useBoardInteraction() {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [dropTarget, setDropTarget] = useState<IssueStatus | null>(null)
  const [draggingTask, setDraggingTask] = useState<string | null>(null)
  const [expandedChildLists, setExpandedChildLists] = useState<Set<string>>(() => new Set())
  // 拖拽期间最后悬停的落点（列/药丸 + 是否非法）：非法列 dragover 不 preventDefault，drop 不触发，只能拖拽结束补 toast
  const lastHoverRef = useRef<{ column: IssueStatus; illegal: boolean } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({ open: menu !== null, onClose: () => setMenu(null), kind: 'popover', name: 'board-card-menu', closeOnOutside: true, autoFocus: false, layerRef: menuRef })
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('blur', close)
    return () => window.removeEventListener('blur', close)
  }, [menu])
  const toggleChildList = (id: string) => {
    setExpandedChildLists((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  return { menu, setMenu, menuRef, dropTarget, setDropTarget, draggingTask, setDraggingTask, lastHoverRef, expandedChildLists, toggleChildList }
}
