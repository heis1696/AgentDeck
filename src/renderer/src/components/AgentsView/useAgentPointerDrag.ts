// Agent 卡片 Pointer 拖拽改组与同组排序（含边缘自动滚动与滚轮驱动）hook。

import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentGroup, AgentInfo as Agent } from '../../api'
import type { AgentViewMode } from '../agents/AgentGroupFilterBar'
import { UNGROUPED_SECTION_KEY } from '../agents/AgentListPanel'
import type { AgentPreferences } from '../agents/agentPreferences'

export interface PointerDragState {
  agent: Agent
  x: number
  y: number
  targetKey: string | null
}

export interface UseAgentPointerDragParams {
  agents: Agent[]
  groups: AgentGroup[]
  preferencesSort: AgentPreferences['sort']
  viewMode: AgentViewMode
  handleMoveAgentToGroup: (agentId: string, targetGroupId: string | undefined) => Promise<void>
  reorderAgent: (source: string, target: string, after: boolean) => void
}

export function useAgentPointerDrag({
  agents,
  groups,
  preferencesSort,
  viewMode,
  handleMoveAgentToGroup,
  reorderAgent
}: UseAgentPointerDragParams) {
  // Pointer 拖拽改组态（替代原生 HTML5 draggable，彻底解决 Windows 拖拽期间滚轮无法滚动页面的问题）
  const [pointerDrag, setPointerDrag] = useState<PointerDragState | null>(null)
  const scrollBodyRef = useRef<HTMLDivElement | null>(null)
  const suppressCardClickUntilRef = useRef(0)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const moveAgentRef = useRef<(agentId: string, targetGroupId: string | undefined) => Promise<void>>(
    async () => {}
  )

  moveAgentRef.current = handleMoveAgentToGroup

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const resolveDropTargetAtPoint = (x: number, y: number): string | null => {
    const elements: Element[] =
      typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(x, y)
        : typeof document.elementFromPoint === 'function'
          ? [document.elementFromPoint(x, y)].filter((el): el is Element => el !== null)
          : []
    for (const el of elements) {
      const card = (el as HTMLElement).closest?.('[data-agent-sort-id]') as HTMLElement | null
      if (card && preferencesSort === 'manual') {
        const rect = card.getBoundingClientRect()
        return `__card__${y >= rect.top + rect.height / 2 ? 'after:' : 'before:'}${encodeURIComponent(card.dataset.agentSortId || '')}`
      }
      const target = (el as HTMLElement).closest?.('[data-drop-group-id]') as HTMLElement | null
      if (target) {
        const key = target.getAttribute('data-drop-group-id')
        if (key) return key
      }
    }
    return null
  }

  const startPointerDrag = (agent: Agent, startX: number, startY: number) => {
    dragCleanupRef.current?.()
    const DRAG_THRESHOLD_PX = 6
    const EDGE_SCROLL_ZONE_PX = 76
    const MAX_EDGE_SCROLL_STEP = 16
    let active = false
    let curX = startX
    let curY = startY
    let curTarget: string | null = null
    let autoScrollRaf = 0

    const syncTarget = () => {
      const nextTarget = resolveDropTargetAtPoint(curX, curY)
      if (nextTarget !== curTarget) {
        curTarget = nextTarget
        setPointerDrag((prev) => (prev ? { ...prev, targetKey: nextTarget } : prev))
      }
    }

    const stopAutoScroll = () => {
      if (autoScrollRaf) {
        cancelAnimationFrame(autoScrollRaf)
        autoScrollRaf = 0
      }
    }

    const runAutoScroll = () => {
      autoScrollRaf = 0
      if (!active) return
      const scroller = scrollBodyRef.current
      if (scroller) {
        const rect = scroller.getBoundingClientRect()
        let delta = 0
        if (curY < rect.top + EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, Math.max(0, (rect.top + EDGE_SCROLL_ZONE_PX - curY) / EDGE_SCROLL_ZONE_PX))
          delta = -Math.max(4, Math.round(ratio * MAX_EDGE_SCROLL_STEP))
        } else if (curY > rect.bottom - EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, Math.max(0, (curY - (rect.bottom - EDGE_SCROLL_ZONE_PX)) / EDGE_SCROLL_ZONE_PX))
          delta = Math.max(4, Math.round(ratio * MAX_EDGE_SCROLL_STEP))
        }
        if (delta !== 0) {
          const before = scroller.scrollTop
          scroller.scrollTop += delta
          if (scroller.scrollTop !== before) syncTarget()
        }
      }
      autoScrollRaf = requestAnimationFrame(runAutoScroll)
    }

    const cleanup = () => {
      stopAutoScroll()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('wheel', onWheel)
      dragCleanupRef.current = null
      setPointerDrag(null)
    }

    const onPointerMove = (ev: PointerEvent) => {
      curX = ev.clientX
      curY = ev.clientY
      if (!active) {
        if (Math.hypot(curX - startX, curY - startY) < DRAG_THRESHOLD_PX) return
        active = true
        curTarget = resolveDropTargetAtPoint(curX, curY)
        setPointerDrag({ agent, x: curX, y: curY, targetKey: curTarget })
        autoScrollRaf = requestAnimationFrame(runAutoScroll)
        return
      }
      curTarget = resolveDropTargetAtPoint(curX, curY)
      setPointerDrag({ agent, x: curX, y: curY, targetKey: curTarget })
    }

    const onWheel = (ev: WheelEvent) => {
      if (!active) return
      const scroller = scrollBodyRef.current
      if (!scroller) return
      // 拖拽期间由滚轮事件显式驱动 .psh-body 滚动（同时兼容像素/行/页三种 deltaMode），
      // 避免按住左键拖拽或指针离开滚动容器时滚轮不生效，并用 preventDefault 防止双重滚动。
      const pixelDeltaY =
        ev.deltaMode === 1
          ? ev.deltaY * 32
          : ev.deltaMode === 2
            ? ev.deltaY * Math.max(scroller.clientHeight, 240)
            : ev.deltaY
      if (pixelDeltaY !== 0) {
        scroller.scrollTop += pixelDeltaY
        ev.preventDefault()
        requestAnimationFrame(syncTarget)
      }
    }

    const onPointerUp = () => {
      const wasActive = active
      const dropKey = curTarget
      cleanup()
      if (!wasActive) return
      // 刚完成拖拽松手时，抑制紧随其后的合成 click 事件，避免误触发打开 AgentStudio
      suppressCardClickUntilRef.current = Date.now() + 250
      if (dropKey?.startsWith('__card__')) {
        const [position, encoded] = dropKey.slice(8).split(':')
        const target = agents.find(a => a.id === decodeURIComponent(encoded || ''))
        if (target && target.id !== agent.id) {
          if (viewMode === 'grouped' && (agent.groupId || '') !== (target.groupId || '')) void moveAgentRef.current(agent.id, target.groupId || undefined)
          reorderAgent(agent.id, target.id, position === 'after')
        }
      } else if (dropKey) {
        const targetGroupId = dropKey === UNGROUPED_SECTION_KEY ? undefined : dropKey
        void moveAgentRef.current(agent.id, targetGroupId)
      }
    }

    const onPointerCancel = () => {
      if (active) suppressCardClickUntilRef.current = Date.now() + 250
      cleanup()
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active) {
        ev.preventDefault()
        suppressCardClickUntilRef.current = Date.now() + 250
        cleanup()
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('wheel', onWheel, { passive: false })
    dragCleanupRef.current = cleanup
  }

  const shouldSuppressCardClick = () => Date.now() < suppressCardClickUntilRef.current

  const pointerDragTargetLabel = useMemo(() => {
    if (!pointerDrag?.targetKey) return null
    if (pointerDrag.targetKey.startsWith('__card__')) return '卡片排序位置'
    if (pointerDrag.targetKey === UNGROUPED_SECTION_KEY) return '未分组'
    return groups.find((g) => g.id === pointerDrag.targetKey)?.name ?? null
  }, [pointerDrag, groups])

  return {
    pointerDrag,
    pointerDragTargetLabel,
    scrollBodyRef,
    startPointerDrag,
    shouldSuppressCardClick
  }
}
