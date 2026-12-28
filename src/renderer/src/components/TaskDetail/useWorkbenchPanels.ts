// 工作台布局状态：窄屏左树收起、右侧抽屉页签与触发器、视口宽度。
import { useEffect, useRef, useState } from 'react'
import type { DrawerTab } from '../task/RightDrawer'

export function useWorkbenchPanels() {
  const [narrowTreeCollapsed, setNarrowTreeCollapsed] = useState(false)
  const [lineageOpenSeq, setLineageOpenSeq] = useState(0)
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null)
  const [propsFocus, setPropsFocus] = useState<'meta' | 'activity' | 'result'>('meta')
  const [drawerFocusSeq, setDrawerFocusSeq] = useState(0)
  const [checkpointsOpen, setCheckpointsOpen] = useState(false)
  const [quickGuideOpen, setQuickGuideOpen] = useState(false)
  const filesTriggerRef = useRef<HTMLButtonElement>(null)
  const splitTriggerRef = useRef<HTMLButtonElement>(null)
  const relayTriggerRef = useRef<HTMLButtonElement>(null)
  const notesTriggerRef = useRef<HTMLButtonElement>(null)
  const propsTriggerRef = useRef<HTMLButtonElement>(null)
  const checkpointsTriggerRef = useRef<HTMLButtonElement>(null)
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
    narrowTreeCollapsed, setNarrowTreeCollapsed, lineageOpenSeq, setLineageOpenSeq,
    drawerTab, setDrawerTab, propsFocus, setPropsFocus, drawerFocusSeq, setDrawerFocusSeq,
    checkpointsOpen, setCheckpointsOpen, quickGuideOpen, setQuickGuideOpen,
    filesTriggerRef, splitTriggerRef, relayTriggerRef, notesTriggerRef, propsTriggerRef,
    checkpointsTriggerRef, quickGuideTriggerRef, lastDrawerTriggerRef, viewportWidth
  }
}
