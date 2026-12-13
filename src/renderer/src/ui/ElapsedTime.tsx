import { memo, useEffect, useState } from 'react'
import { fmtDuration } from '../api'

export const ElapsedTime = memo(function ElapsedTime({
  startedAt,
  endedAt,
  running,
  prefix = '',
  fallback = '—'
}: {
  startedAt?: number
  endedAt?: number
  running: boolean
  prefix?: string
  fallback?: string
}) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!running || !startedAt || endedAt) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running, startedAt, endedAt])

  // 未启动/已停止但缺终止时间（排队中、残留旧 startedAt 的任务）不算耗时，防「now - startedAt」假耗时
  if (!startedAt || (!running && endedAt == null)) return <>{fallback}</>
  const duration = Math.max(0, (endedAt ?? now) - startedAt)
  return <>{prefix}{fmtDuration(duration) || '0s'}</>
})
