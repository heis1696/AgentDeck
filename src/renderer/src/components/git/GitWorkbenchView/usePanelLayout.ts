// 面板布局：窄屏判定、仓库侧栏开合与多仓总览开关。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { readSidebarCollapsed, sidebarCollapsedKey } from './storage'

export function usePanelLayout() {
  const shell = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  const [navigation, setNavigation] = useState<boolean>()
  useLayoutEffect(() => {
    const root = shell.current
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 960))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  useEffect(() => setNavigation(undefined), [compact])
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed)
  const [multiRepoOpen, setMultiRepoOpen] = useState(false)
  const showNavigation = (navigation ?? (!compact && !sidebarCollapsed)) && !multiRepoOpen

  function toggleSidebar() {
    setMultiRepoOpen(false)
    if (compact) {
      setNavigation(!showNavigation)
      return
    }
    const nextVisible = !showNavigation
    setNavigation(undefined)
    setSidebarCollapsed(!nextVisible)
    try { window.localStorage.setItem(sidebarCollapsedKey, nextVisible ? '0' : '1') } catch {}
  }

  return { shell, compact, setNavigation, showNavigation, toggleSidebar, multiRepoOpen, setMultiRepoOpen }
}
