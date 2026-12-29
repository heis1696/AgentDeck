// 工作台布局状态：窄屏左树收起、右侧抽屉页签与触发器、双侧栏宽度与视口宽度。
import { useEffect, useRef, useState } from 'react'
import { readSavedDrawerWidth, type DrawerTab } from '../task/RightDrawer'

function readSavedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    const value = Number(raw)
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
  } catch {
    return fallback
  }
}

export function useWorkbenchPanels() {
  const [narrowTreeCollapsed, setNarrowTreeCollapsed] = useState(false)
  const [autoTreeOverridden, setAutoTreeOverridden] = useState(false)
  const [lineageOpenSeq, setLineageOpenSeq] = useState(0)
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null)
  const [propsFocus, setPropsFocus] = useState<'meta' | 'activity' | 'result'>('meta')
  const [drawerFocusSeq, setDrawerFocusSeq] = useState(0)
  const [checkpointsOpen, setCheckpointsOpen] = useState(false)
  const [quickGuideOpen, setQuickGuideOpen] = useState(false)
  const [treeWidth, setTreeWidth] = useState(() => readSavedWidth('agentdeck:mission-tree-width', 264, 210, 540))
  const [liveTreeWidth, setLiveTreeWidth] = useState(() => readSavedWidth('agentdeck:mission-tree-width', 264, 210, 540))
  const [drawerWidth, setDrawerWidth] = useState(() => readSavedDrawerWidth())
  const filesTriggerRef = useRef<HTMLButtonElement>(null)
  const splitTriggerRef = useRef<HTMLButtonElement>(null)
  const relayTriggerRef = useRef<HTMLButtonElement>(null)
  const notesTriggerRef = useRef<HTMLButtonElement>(null)
  const propsTriggerRef = useRef<HTMLButtonElement>(null)
  const moreMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const quickGuideTriggerRef = useRef<HTMLButtonElement>(null)
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))

  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth)
      if (window.innerWidth > 960) setNarrowTreeCollapsed(false)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return {
    narrowTreeCollapsed, setNarrowTreeCollapsed, autoTreeOverridden, setAutoTreeOverridden,
    lineageOpenSeq, setLineageOpenSeq, drawerTab, setDrawerTab, propsFocus, setPropsFocus,
    drawerFocusSeq, setDrawerFocusSeq, checkpointsOpen, setCheckpointsOpen, quickGuideOpen, setQuickGuideOpen,
    treeWidth, setTreeWidth, liveTreeWidth, setLiveTreeWidth, drawerWidth, setDrawerWidth,
    filesTriggerRef, splitTriggerRef, relayTriggerRef, notesTriggerRef, propsTriggerRef,
    moreMenuTriggerRef, quickGuideTriggerRef, lastDrawerTriggerRef, viewportWidth
  }
}
