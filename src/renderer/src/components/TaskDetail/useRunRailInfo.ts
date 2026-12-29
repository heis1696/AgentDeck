// 运行檐与诊断浮层的实时信息：未闭合活跃工具、权威运行阶段与详情、活跃直属子单、协作会议与咨询。
import { useMemo } from 'react'
import { isFeedbackBoundaryEvent, type Task } from '../../../../shared/types'
import {
  describeTaskRuntimeStage,
  getRuntimeStageMeta,
  type RuntimeStageGroup,
  type RuntimeStageId,
  type TaskRuntimeStatus
} from '../../../../shared/runtime-status'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { useTaskEvents } from '../../hooks/useTaskEvents'

interface RunRailInfoOptions {
  events: ReturnType<typeof useTaskEvents>['events']
  tasks: Task[]
  rootId: string
  councils: InnerCouncilRecord[]
  consults: ConsultRecord[]
  focusedTask: Task
}

export interface RunRailActivity {
  started: boolean
  label: string
  title: string
  toolName: string
  startedAt?: number
}

export interface ResolvedRunRailStage {
  phase: RuntimeStageId
  group: RuntimeStageGroup
  label: string
  shortLabel: string
  detail?: string
  since: number
  lastActivityAt: number
  replyEmittedAt?: number
  afterReply: boolean
  fromRuntimeStatus: boolean
}

interface OpenToolEntry {
  key?: string
  name: string
  args?: string
  ts: number
}

function normalizeToolArgsText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw
  if (raw == null) return undefined
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  try {
    return JSON.stringify(raw)
  } catch {
    return undefined
  }
}

function trackOpenToolsAndReply(events: ReturnType<typeof useTaskEvents>['events']): {
  currentActivity: RunRailActivity | null
  streamingSince: number
  replyEmittedAt: number
} {
  const openTools: OpenToolEntry[] = []
  let streamingSince = 0
  let replyEmittedAt = 0

  for (const ev of events) {
    if (ev.kind === 'user' || (ev.kind === 'status' && isFeedbackBoundaryEvent(ev))) {
      openTools.length = 0
      streamingSince = 0
      replyEmittedAt = 0
      continue
    }
    if (ev.kind === 'final') {
      openTools.length = 0
      streamingSince = 0
      if (ev.text?.trim() && ev.ts > 0) replyEmittedAt = ev.ts
      continue
    }
    if (ev.kind === 'text') {
      if (ev.text?.trim() && !streamingSince && ev.ts > 0) streamingSince = ev.ts
      continue
    }
    if (ev.kind !== 'tool') continue

    const data = ev.data as { phase?: string; args?: unknown; toolId?: unknown; toolCallId?: unknown; callId?: unknown } | undefined
    const phase = data?.phase
    const rawId = data?.toolId ?? data?.toolCallId ?? data?.callId
    const key = typeof rawId === 'string' && rawId.trim()
      ? rawId.trim()
      : (typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : undefined)
    const name = ev.text || ''
    const argsText = normalizeToolArgsText(data?.args)

    if (phase === 'started' || phase === 'running') {
      streamingSince = 0
      const top = openTools[openTools.length - 1]
      if (!key && top && !top.key && top.name === name && top.args === argsText) {
        continue
      }
      if (key) {
        const existing = openTools.find((entry) => entry.key === key)
        if (existing) {
          if (name) existing.name = name
          if (argsText !== undefined) existing.args = argsText
          continue
        }
      }
      openTools.push({ key, name, args: argsText, ts: ev.ts })
      continue
    }

    if (phase === 'result' || phase === 'completed' || phase === 'failed' || phase === 'error' || phase === 'cancelled' || phase === 'canceled') {
      let matchIdx = -1
      if (key) {
        for (let i = openTools.length - 1; i >= 0; i--) {
          if (openTools[i].key === key) {
            matchIdx = i
            break
          }
        }
      }
      if (matchIdx < 0 && name) {
        for (let i = openTools.length - 1; i >= 0; i--) {
          if (!openTools[i].key && openTools[i].name === name) {
            matchIdx = i
            break
          }
        }
      }
      if (matchIdx < 0 && name) {
        for (let i = openTools.length - 1; i >= 0; i--) {
          if (openTools[i].name === name) {
            matchIdx = i
            break
          }
        }
      }
      if (matchIdx < 0 && openTools.length > 0) {
        matchIdx = openTools.length - 1
      }
      if (matchIdx >= 0) openTools.splice(matchIdx, 1)
    }
  }

  let currentActivity: RunRailActivity | null = null
  for (let i = openTools.length - 1; i >= 0; i--) {
    const active = openTools[i]
    if (!active.name) continue
    const firstArg = active.args ? active.args.split('\n')[0].trim().slice(0, 64) : ''
    currentActivity = {
      started: true,
      label: firstArg ? `${active.name} · ${firstArg}` : active.name,
      title: active.args ? `${active.name}: ${active.args}` : active.name,
      toolName: active.name,
      ...(active.ts > 0 ? { startedAt: active.ts } : {})
    }
    break
  }

  return { currentActivity, streamingSince, replyEmittedAt }
}

// 详情页计算事件兜底，运行檐单独订阅阶段变化并复用这里的投影。
export function runtimeRailStage(focusedTask: Task, lastEventAt: number, replyEmittedAt = 0): ResolvedRunRailStage | null {
  const rt: TaskRuntimeStatus | undefined = focusedTask.runtimeStatus
  if (!rt) return null
  const meta = getRuntimeStageMeta(rt.phase)
  const fallbackSince = rt.since || focusedTask.startedAt || focusedTask.createdAt || Date.now()
  return {
    phase: rt.phase,
    group: rt.group || meta.group,
    label: rt.label || meta.label,
    shortLabel: meta.shortLabel,
    ...(rt.detail ? { detail: rt.detail } : {}),
    since: fallbackSince,
    lastActivityAt: rt.lastActivityAt || lastEventAt || fallbackSince,
    ...(rt.replyEmittedAt ? { replyEmittedAt: rt.replyEmittedAt } : replyEmittedAt > 0 ? { replyEmittedAt } : {}),
    afterReply: Boolean(rt.afterReply || meta.afterReply),
    fromRuntimeStatus: true
  }
}

export function useRunRailInfo({ events, tasks, rootId, councils, consults, focusedTask }: RunRailInfoOptions) {
  const { currentActivity, streamingSince, replyEmittedAt } = useMemo(
    () => trackOpenToolsAndReply(events),
    [events]
  )
  const lastEventAt = events.length ? events[events.length - 1].ts : 0

  const runningWorkersCount = useMemo(
    () => tasks.filter((item) => item.parentTaskId === focusedTask.id && !item.consult && !item.council && item.status === 'running').length,
    [focusedTask.id, tasks]
  )

  const activeChildren = useMemo(
    () => tasks.filter((item) =>
      item.parentTaskId === focusedTask.id
      && !item.consult
      && !item.council
      && (item.status === 'running' || item.status === 'queued')
    ),
    [focusedTask.id, tasks]
  )

  const focusedCouncils = useMemo(
    () => councils.filter((item) => item.parentTaskId === focusedTask.id),
    [councils, focusedTask.id]
  )

  const runningCouncil = useMemo(
    () => focusedCouncils.find((item) => item.status === 'running')
      ?? (focusedTask.id === rootId ? councils.find((item) => item.status === 'running') ?? null : null),
    [councils, focusedCouncils, focusedTask.id, rootId]
  )

  const focusedConsults = useMemo(
    () => consults.filter((item) => item.parentTaskId === focusedTask.id),
    [consults, focusedTask.id]
  )

  const runningConsult = useMemo(
    () => focusedConsults.find((item) => item.status === 'running' || item.status === 'pending_confirm')
      ?? (focusedTask.id === rootId ? consults.find((item) => item.status === 'running') ?? null : null),
    [consults, focusedConsults, focusedTask.id, rootId]
  )

  const stage = useMemo<ResolvedRunRailStage | null>(() => {
    if (focusedTask.status !== 'running' && focusedTask.status !== 'queued') return null
    const live = runtimeRailStage(focusedTask, lastEventAt, replyEmittedAt)
    if (live) return live

    const described = describeTaskRuntimeStage(focusedTask)
    if (described && described.phase) {
      const meta = getRuntimeStageMeta(described.phase)
      const since = described.since || focusedTask.startedAt || focusedTask.createdAt || Date.now()
      const lastActivityAt = focusedTask.backgroundWait?.lastActivityAt || lastEventAt || since
      return {
        phase: described.phase,
        group: meta.group,
        label: described.label,
        shortLabel: described.shortLabel,
        ...(described.detail ? { detail: described.detail } : {}),
        since,
        lastActivityAt,
        ...(described.afterReply && replyEmittedAt > 0 ? { replyEmittedAt } : {}),
        afterReply: described.afterReply,
        fromRuntimeStatus: false
      }
    }

    if (currentActivity) {
      const meta = getRuntimeStageMeta('tool')
      const since = currentActivity.startedAt || lastEventAt || focusedTask.startedAt || focusedTask.createdAt || Date.now()
      return {
        phase: 'tool',
        group: meta.group,
        label: meta.label,
        shortLabel: meta.shortLabel,
        detail: currentActivity.label,
        since,
        lastActivityAt: lastEventAt || since,
        afterReply: false,
        fromRuntimeStatus: false
      }
    }

    if (streamingSince > 0) {
      const meta = getRuntimeStageMeta('streaming')
      return {
        phase: 'streaming',
        group: meta.group,
        label: meta.label,
        shortLabel: meta.shortLabel,
        detail: '正在输出回复内容',
        since: streamingSince,
        lastActivityAt: lastEventAt || streamingSince,
        afterReply: false,
        fromRuntimeStatus: false
      }
    }

    if (replyEmittedAt > 0) {
      const meta = getRuntimeStageMeta('backend_settling')
      return {
        phase: 'backend_settling',
        group: meta.group,
        label: meta.label,
        shortLabel: meta.shortLabel,
        detail: `${focusedTask.backend} 回复文本已输出，等待会话收口`,
        since: replyEmittedAt,
        lastActivityAt: lastEventAt || replyEmittedAt,
        replyEmittedAt,
        afterReply: true,
        fromRuntimeStatus: false
      }
    }

    const fallbackPhase: RuntimeStageId = lastEventAt > 0 ? 'thinking' : 'starting'
    const meta = getRuntimeStageMeta(fallbackPhase)
    const since = lastEventAt || focusedTask.startedAt || focusedTask.createdAt || Date.now()
    return {
      phase: fallbackPhase,
      group: meta.group,
      label: meta.label,
      shortLabel: meta.shortLabel,
      ...(focusedTask.backend ? { detail: `${focusedTask.backend} 会话运行中` } : {}),
      since,
      lastActivityAt: lastEventAt || since,
      afterReply: false,
      fromRuntimeStatus: false
    }
  }, [currentActivity, focusedTask, lastEventAt, replyEmittedAt, streamingSince])

  return {
    currentActivity,
    lastEventAt,
    runningWorkersCount,
    activeChildren,
    focusedCouncils,
    runningCouncil,
    focusedConsults,
    runningConsult,
    stage
  }
}
