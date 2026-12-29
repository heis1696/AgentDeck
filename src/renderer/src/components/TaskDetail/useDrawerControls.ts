// 右侧抽屉的打开/切换动作与 Ctrl+1..5 快捷键。
import { useCallback, useEffect, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { isComposingKey } from '../../ui/interaction-center'
import { interactionLayers } from '../../ui/interaction-layer'
import type { DrawerTab } from '../task/RightDrawer'

interface DrawerControlsOptions {
  viewportWidth: number
  showRelayTab: boolean
  setDrawerTab: Dispatch<SetStateAction<DrawerTab | null>>
  setNarrowTreeCollapsed: (next: boolean) => void
  setPropsFocus: (next: 'meta' | 'activity' | 'result') => void
  setDrawerFocusSeq: Dispatch<SetStateAction<number>>
  filesTriggerRef: RefObject<HTMLButtonElement>
  splitTriggerRef: RefObject<HTMLButtonElement>
  relayTriggerRef: RefObject<HTMLButtonElement>
  notesTriggerRef: RefObject<HTMLButtonElement>
  propsTriggerRef: RefObject<HTMLButtonElement>
  lastDrawerTriggerRef: MutableRefObject<HTMLElement | null>
}

export function useDrawerControls({
  viewportWidth, showRelayTab, setDrawerTab, setNarrowTreeCollapsed, setPropsFocus, setDrawerFocusSeq,
  filesTriggerRef, splitTriggerRef, relayTriggerRef, notesTriggerRef, propsTriggerRef, lastDrawerTriggerRef
}: DrawerControlsOptions) {
  const openDrawer = useCallback((next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
    const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
      files: filesTriggerRef.current,
      split: splitTriggerRef.current,
      relay: relayTriggerRef.current,
      notes: notesTriggerRef.current,
      props: propsTriggerRef.current
    }
    if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
    if (next === 'props' && focusProps) setPropsFocus(focusProps)
    setDrawerTab((prev) => {
      const target = prev === next && !focusProps ? null : next
      if (target && viewportWidth <= 960) setNarrowTreeCollapsed(true)
      return target
    })
  }, [viewportWidth])

  const switchDrawerFromInside = useCallback((next: DrawerTab) => {
    const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
      files: filesTriggerRef.current,
      split: splitTriggerRef.current,
      relay: relayTriggerRef.current,
      notes: notesTriggerRef.current,
      props: propsTriggerRef.current
    }
    if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
    setDrawerTab(next)
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [viewportWidth])
  const onOpenFilesDrawer = useCallback(() => openDrawer('files'), [openDrawer])

  // Ctrl+1..6 快捷打开/切换右侧抽屉并将焦点移入抽屉页签（与键盘契约一致）
  useEffect(() => {
    const activateByShortcut = (next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
      const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
        files: filesTriggerRef.current,
        split: splitTriggerRef.current,
        relay: relayTriggerRef.current,
        notes: notesTriggerRef.current,
        props: propsTriggerRef.current
      }
      if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
      if (next === 'props' && focusProps) setPropsFocus(focusProps)
      setDrawerTab(next)
      setDrawerFocusSeq((seq) => seq + 1)
      if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // 有模态对话框打开时禁止抽屉快捷键在模态上方偷开背景抽屉
      if (event.defaultPrevented || isComposingKey(event) || interactionLayers.topModal()) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key === '1') { event.preventDefault(); activateByShortcut('files') }
      else if (event.key === '2') { event.preventDefault(); activateByShortcut('split') }
      else if (event.key === '3') { event.preventDefault(); activateByShortcut('props', 'meta') }
      else if (event.key === '4') { event.preventDefault(); activateByShortcut('props', 'result') }
      else if (event.key === '5') { event.preventDefault(); activateByShortcut('notes') }
      else if (event.key === '6' && showRelayTab) { event.preventDefault(); activateByShortcut('relay') }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [showRelayTab, viewportWidth])

  return { openDrawer, switchDrawerFromInside, onOpenFilesDrawer }
}
