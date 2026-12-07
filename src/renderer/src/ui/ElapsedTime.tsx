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

  if (!startedAt) return <>{fallback}</>
  const duration = Math.max(0, (endedAt ?? now) - startedAt)
  return <>{prefix}{fmtDuration(duration)}</>
})
