// 时间线滚动、自动跟随与回合导航。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { scrollElementTo } from '../../ui/motion'
import { FOLLOW_EPSILON } from '../task/TurnTimeline'

export function useTimelineScroll(
  turns: ReturnType<typeof useTurnTimeline>['turns'],
  focusedNodeId: string,
  focusedTask: Task
) {
  // 时间线滚动与跟随
  const logRef = useRef<HTMLDivElement>(null!)
  const navFrameRef = useRef(0)
  const [following, setFollowing] = useState(true)
  const [activeNav, setActiveNav] = useState(0)
  const followingRef = useRef(true)
  followingRef.current = following

  useEffect(() => () => {
    if (navFrameRef.current) cancelAnimationFrame(navFrameRef.current)
  }, [])

  const updateActiveNav = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-turn-idx]'))
    if (!nodes.length) {
      setActiveNav(0)
      return
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_EPSILON) {
      setActiveNav(Number(nodes[nodes.length - 1].dataset.turnIdx ?? '0'))
      return
    }
    const threshold = el.getBoundingClientRect().top + Math.max(48, el.clientHeight * 0.28)
    let activeIdx = Number(nodes[0].dataset.turnIdx ?? '0')
    for (const node of nodes) {
      if (node.getBoundingClientRect().top <= threshold) {
        activeIdx = Number(node.dataset.turnIdx ?? '0')
      } else {
        break
      }
    }
    setActiveNav(activeIdx)
  }, [])

  const scheduleUpdateActiveNav = useCallback(() => {
    if (navFrameRef.current) return
    navFrameRef.current = requestAnimationFrame(() => {
      navFrameRef.current = 0
      updateActiveNav()
    })
  }, [updateActiveNav])

  useEffect(() => {
    followingRef.current = true
    setFollowing(true)
    setActiveNav(Math.max(0, turns.length - 1))
  }, [focusedNodeId, focusedTask.id])

  useEffect(() => {
    if (!followingRef.current) return
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
    scheduleUpdateActiveNav()
  }, [turns, focusedNodeId, focusedTask.id, scheduleUpdateActiveNav])

  const handleLogScroll = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_EPSILON
    followingRef.current = nearBottom
    setFollowing(nearBottom)
    scheduleUpdateActiveNav()
  }, [scheduleUpdateActiveNav])

  const followLatest = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    const el = logRef.current
    if (!el) return
    scrollElementTo(el, el.scrollHeight)
    if (turns.length) setActiveNav(turns.length - 1)
  }, [turns.length])

  const navigateToTurn = useCallback((index: number) => {
    const log = logRef.current
    const target = log?.querySelector<HTMLElement>(`#turn-${index}`)
    if (!log || !target) return
    followingRef.current = false
    setActiveNav(index)
    setFollowing(false)
    scrollElementTo(log, Math.max(0, log.scrollTop + target.getBoundingClientRect().top - log.getBoundingClientRect().top - 40))
  }, [])

  const onSentFollowUp = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [])

  return { logRef, following, activeNav, handleLogScroll, followLatest, navigateToTurn, onSentFollowUp }
}
