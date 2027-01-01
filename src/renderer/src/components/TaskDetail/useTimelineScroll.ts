// 时间线滚动、自动跟随与回合导航。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { scrollElementTo } from '../../ui/motion'
import { FOLLOW_EPSILON } from '../task/TurnTimeline'

const turnIndexOf = (node: HTMLElement | undefined) => Number(node?.dataset.turnIdx ?? '0')

/** 贴底时只需要最后一个回合节点：从末尾往前找，不遍历全部回合 */
function lastTurnNode(log: HTMLElement): HTMLElement | undefined {
  for (let child = log.lastElementChild; child; child = child.previousElementSibling) {
    const nested = child.querySelectorAll<HTMLElement>('[data-turn-idx]')
    if (nested.length) return nested[nested.length - 1]
    if (child.matches('[data-turn-idx]')) return child as HTMLElement
  }
  return undefined
}

export function useTimelineScroll(
  turns: ReturnType<typeof useTurnTimeline>['turns'],
  focusedNodeId: string,
  focusedTask: Task
) {
  // 时间线滚动与跟随
  const logRef = useRef<HTMLDivElement>(null!)
  const frameRef = useRef(0)
  const pinPendingRef = useRef(false)
  /** 最近一次确认贴底时的滚动位置 */
  const pinnedRef = useRef<{ el: HTMLElement; top: number } | null>(null)
  const [following, setFollowing] = useState(true)
  const [activeNav, setActiveNav] = useState(0)
  const followingRef = useRef(true)
  followingRef.current = following

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current)
    frameRef.current = 0
  }, [])

  // 每帧最多一次：贴底写入与回合定位合在一起。rAF 在绘制前执行，且晚于同帧的滚动事件。
  const measure = useCallback(() => {
    frameRef.current = 0
    const pin = pinPendingRef.current
    pinPendingRef.current = false
    const el = logRef.current
    if (!el) return
    if (followingRef.current) {
      if (pin) {
        el.scrollTop = el.scrollHeight
        pinnedRef.current = { el, top: el.scrollTop }
      }
      setActiveNav(turnIndexOf(lastTurnNode(el)))
      return
    }
    const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-turn-idx]'))
    if (!nodes.length) {
      setActiveNav(0)
      return
    }
    const threshold = el.getBoundingClientRect().top + Math.max(48, el.clientHeight * 0.28)
    let activeIdx = turnIndexOf(nodes[0])
    for (const node of nodes) {
      if (node.getBoundingClientRect().top <= threshold) {
        activeIdx = turnIndexOf(node)
      } else {
        break
      }
    }
    setActiveNav(activeIdx)
  }, [])

  const scheduleMeasure = useCallback(() => {
    if (!frameRef.current) frameRef.current = requestAnimationFrame(measure)
  }, [measure])

  useLayoutEffect(() => {
    followingRef.current = true
    pinnedRef.current = null
    setFollowing(true)
    setActiveNav(Math.max(0, turns.length - 1))
  }, [focusedNodeId, focusedTask.id])

  useLayoutEffect(() => {
    if (!followingRef.current) return
    pinPendingRef.current = true
    if (pinnedRef.current) {
      scheduleMeasure()
      return
    }
    // 切任务后的首次贴底当场完成：首屏补齐紧接着就会往上插内容，晚一帧会被当成用户上翻
    if (frameRef.current) cancelAnimationFrame(frameRef.current)
    measure()
  }, [turns, focusedNodeId, focusedTask.id, measure, scheduleMeasure])

  const handleLogScroll = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const top = el.scrollTop
    const pinned = pinnedRef.current
    // 自己贴底触发的滚动事件可能晚于下一批内容：位置没有上移就仍算跟随
    const nearBottom = (followingRef.current && pinned?.el === el && top >= pinned.top - 1)
      || el.scrollHeight - top - el.clientHeight < FOLLOW_EPSILON
    if (nearBottom) pinnedRef.current = { el, top }
    followingRef.current = nearBottom
    setFollowing(nearBottom)
    scheduleMeasure()
  }, [scheduleMeasure])

  const followLatest = useCallback(() => {
    followingRef.current = true
    pinnedRef.current = null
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
    pinnedRef.current = null
    setActiveNav(index)
    setFollowing(false)
    scrollElementTo(log, Math.max(0, log.scrollTop + target.getBoundingClientRect().top - log.getBoundingClientRect().top - 40))
  }, [])

  const onSentFollowUp = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    const log = logRef.current
    if (!log) return
    log.scrollTop = log.scrollHeight
    pinnedRef.current = { el: log, top: log.scrollTop }
  }, [])

  return { logRef, following, activeNav, handleLogScroll, followLatest, navigateToTurn, onSentFollowUp }
}
