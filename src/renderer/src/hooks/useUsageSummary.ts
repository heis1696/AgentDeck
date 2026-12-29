import { useCallback, useEffect, useRef, useState } from 'react'
import { bridge } from '../api'
import type { AnalyticsSummary, Task, TaskStatus, TaskUsage } from '../../../shared/types'

export type UsageRange = 'today' | '7d' | '30d' | 'all'

/** 一份成功快照连同它自己的范围——范围是快照的属性，不是页面的当前选择 */
export interface UsageSnapshot {
  range: UsageRange
  summary: AnalyticsSummary
}

export const USAGE_REFRESH_DEBOUNCE_MS = 250
export const USAGE_REFRESH_MIN_INTERVAL_MS = 1000
export const USAGE_REFRESH_MAX_WAIT_MS = 1200

interface UsageSemantics {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  reportedCostPicoUsd?: string
  durationMs: number
  turns: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  tokensReported: boolean
  costReported: boolean
}

interface TrackedUsageTask {
  status: TaskStatus
  endedAt?: number
  isContainer: boolean
  usage: UsageSemantics
  failureKey: string
}

interface InFlightRequest {
  invalidation: number
  since?: number
  startedAt: number
  promise: Promise<void>
}

const MAX_TRACKED_TASKS = 5000
const MAX_DELETED_IDS = 1000

const finiteNonNeg = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled'
}

/** 计算给定范围的统计起始时间戳（本地自然日边界）。 */
function sinceForRange(range: UsageRange, nowMs: number = Date.now()): number | undefined {
  if (range === 'all') return undefined
  const now = new Date(nowMs)
  const offsetDays = range === 'today' ? 0 : range === '7d' ? 6 : 29
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - offsetDays).getTime()
}

/** 把 TaskUsage 投影为与 analytics.ts / UsageView 语义等价的规范字段，避免整任务序列化。 */
function normalizeUsageSemantics(usage?: TaskUsage): UsageSemantics {
  const inputTokens = finiteNonNeg(usage?.inputTokens)
  const outputTokens = finiteNonNeg(usage?.outputTokens)
  const rawTotal = finiteNonNeg(usage?.totalTokens)
  const totalTokens = rawTotal || (inputTokens + outputTokens)
  const costUsd = finiteNonNeg(usage?.costUsd)
  const durationMs = finiteNonNeg(usage?.durationMs)
  const turns = finiteNonNeg(usage?.turns)
  const cacheReadTokens = finiteNonNeg(usage?.cacheReadTokens)
  const cacheWriteTokens = finiteNonNeg(usage?.cacheWriteTokens)
  const reasoningTokens = finiteNonNeg(usage?.reasoningTokens)
  const tokensReported = usage?.tokensReported ?? Boolean(totalTokens || inputTokens || outputTokens)
  const costReported = usage?.costReported ?? (costUsd > 0)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
    reportedCostPicoUsd: costReported ? usage?.reportedCostPicoUsd : undefined,
    durationMs,
    turns,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    tokensReported,
    costReported
  }
}

const emptyUsage = normalizeUsageSemantics()
const usageFields = Object.keys(emptyUsage) as (keyof UsageSemantics)[]
function sameUsageSemantics(a: UsageSemantics, b: UsageSemantics): boolean {
  return usageFields.every(key => a[key] === b[key])
}

function failureSignature(task: Task): string {
  if (task.status !== 'failed') return ''
  const code = task.failure?.code ?? ''
  const title = task.failure?.title ?? task.error ?? ''
  const retryable = task.failure?.retryable ? '1' : '0'
  return `${code}\0${title}\0${retryable}`
}

/** 仅在任务终态切换、failure 构成变化、或 usage 语义变化时判失效；忽略事件数/纯运行态/重复终态。 */
function shouldInvalidateOnTaskUpdate(
  seen: Map<string, TrackedUsageTask>,
  deleted: Set<string>,
  task: Task
): boolean {
  if (!task || typeof task.id !== 'string' || !task.id) return false
  deleted.delete(task.id)

  const prev = seen.get(task.id)
  if (!prev && seen.size >= MAX_TRACKED_TASKS) {
    const oldest = seen.keys().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }

  const isContainer = task.meetingTaskRole === 'container'
  const usage = normalizeUsageSemantics(task.usage)
  const failSig = failureSignature(task)
  seen.set(task.id, {
    status: task.status,
    endedAt: task.endedAt,
    isContainer,
    usage,
    failureKey: failSig
  })

  if (!prev) {
    if (isContainer) return false
    return isTerminalTaskStatus(task.status) || !sameUsageSemantics(usage, emptyUsage)
  }

  if (prev.isContainer && isContainer) return false
  if (prev.isContainer !== isContainer) return true

  const terminalChanged =
    prev.status !== task.status && (isTerminalTaskStatus(prev.status) || isTerminalTaskStatus(task.status))
  if (terminalChanged) return true
  if (isTerminalTaskStatus(task.status) && prev.endedAt !== task.endedAt) return true

  if (!sameUsageSemantics(prev.usage, usage)) return true
  if (prev.failureKey !== failSig) return true

  return false
}

/** 删除非容器任务（含挂载前已存在但未曾收到过更新的任务）时失效；重复删除幂等忽略。 */
function shouldInvalidateOnTaskDelete(
  seen: Map<string, TrackedUsageTask>,
  deleted: Set<string>,
  taskId: string
): boolean {
  if (typeof taskId !== 'string' || !taskId) return false
  const prev = seen.get(taskId)
  seen.delete(taskId)
  if (prev?.isContainer) return false
  if (deleted.has(taskId)) return false
  if (deleted.size >= MAX_DELETED_IDS) {
    const oldest = deleted.values().next().value
    if (oldest !== undefined) deleted.delete(oldest)
  }
  deleted.add(taskId)
  return true
}

/**
 * 用量汇总查询 hook：
 * - 初载、范围切换与手动刷新/重试立即拉取；切范围期间保留旧快照且乱序只接受当前范围；
 * - 同参数在途保持单飞，不作废在途请求；期间多次失效合并为落地后补拉一次；
 * - 自动失效调度同时受防抖、最小间隔与最长等待（防持续事件饿死）约束，卸载释放全部句柄。
 */
export function useUsageSummary(range: UsageRange) {
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const request = useRef<(range: UsageRange) => Promise<void>>(() => Promise.resolve())

  useEffect(() => {
    const seen = new Map<string, TrackedUsageTask>()
    const deleted = new Set<string>()
    const flights = new Map<UsageRange, InFlightRequest>()
    let active: UsageRange | undefined
    let invalidation = 0
    let lastStart = -Infinity
    let firstDirty: number | undefined
    let lastDirty = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let scheduledAt: number | undefined

    function cancelTimer() {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      scheduledAt = undefined
    }

    function schedule() {
      if (!active || flights.has(active) || firstDirty === undefined) return
      const target = Math.max(lastStart + USAGE_REFRESH_MIN_INTERVAL_MS,
        Math.min(lastDirty + USAGE_REFRESH_DEBOUNCE_MS, firstDirty + USAGE_REFRESH_MAX_WAIT_MS))
      if (scheduledAt === target) return
      cancelTimer()
      scheduledAt = target
      timer = setTimeout(() => {
        if (active) void load(active, true)
      }, Math.max(0, target - Date.now()))
    }

    function invalidate() {
      invalidation++
      lastDirty = Date.now()
      firstDirty ??= lastDirty
      schedule()
    }

    function load(target: UsageRange, silent = false): Promise<void> {
      cancelTimer()
      if (target !== active) firstDirty = undefined
      active = target
      if (!silent) setLoading(true)
      const startedAt = Date.now()
      const since = sinceForRange(target, startedAt)
      const existing = flights.get(target)
      // 快速 A → B → A 复用在途读取，期间有失效则在落地后补一次。
      if (existing && existing.since === since) {
        lastStart = existing.startedAt
        if (existing.invalidation !== invalidation) firstDirty ??= lastDirty
        return existing.promise
      }

      firstDirty = undefined
      lastStart = startedAt
      const flight: InFlightRequest = { invalidation, since, startedAt, promise: Promise.resolve() }
      flights.set(target, flight)
      const current = () => active === target && flights.get(target) === flight
      flight.promise = (async () => {
        try {
          const summary = await bridge.analytics.summary({ since })
          if (current()) {
            setSnapshot({ range: target, summary })
            setError(null)
          }
        } catch (cause) {
          if (current()) setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          if (flights.get(target) === flight) {
            flights.delete(target)
            if (active === target) {
              setLoading(false)
              schedule()
            }
          }
        }
      })()
      return flight.promise
    }

    request.current = load
    const offUpdated = bridge.tasks.onUpdated(task => {
      if (shouldInvalidateOnTaskUpdate(seen, deleted, task)) invalidate()
    })
    const offDeleted = bridge.tasks.onDeleted?.(id => {
      if (shouldInvalidateOnTaskDelete(seen, deleted, id)) invalidate()
    })
    return () => {
      active = undefined
      request.current = () => Promise.resolve()
      cancelTimer()
      flights.clear()
      offUpdated()
      offDeleted?.()
    }
  }, [])

  const refresh = useCallback(() => request.current(range), [range])
  useEffect(() => { void refresh() }, [refresh])

  return { snapshot, loading, error, refresh }
}
