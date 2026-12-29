// 派单泳道（teardown §7.1：父子分行泳道 + 统一时间基准，嵌入右侧抽屉「属性与动态 → 动态」区顶部）。
// 红线：
// - 无派单时不占位（buildDispatchTimeline 返回 null 即不渲染）。
// - 每行折叠时也始终显示泳道条；仅单行展开时才按对应 id 调 bridge.tasks.events 有界懒读，
//   不提前遍扫子单、面板未展开不读；切换/收起/迟到请求按 seq 隔离丢弃。
// - 追问会覆盖 startedAt 并清空 endedAt / delegateDeliveredAt → 标注「最近一次执行」，
//   轮次（roundKey）变化后缓存失效重读，历史轮次不计入精确时长。
// - Task.usage 缺失显示「用量未知」不当 0；费用只在可信时展示，不臆造。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { bridge, fmtClockTime, fmtDuration, fmtTokens } from '../../api'
import type { Run, Task, TaskEvent } from '../../../../shared/types'
import {
  axisPercent,
  buildDispatchTimeline,
  DISPATCH_LANE_STATE_LABELS,
  formatAxisOffset,
  type DispatchLane
} from './dispatchTimelineModel'
import './dispatch-timeline.css'

/** 有界扫描上限：懒读事件最多扫描最近 N 条提炼里程碑，超出部分只提示条数不逐条处理 */
const EVENTS_SCAN_LIMIT = 240
/** 事件缓存上限（按 taskId@roundKey 键），超出整表清空防泄漏 */
const EVENTS_CACHE_LIMIT = 16

interface LaneMilestones {
  firstTs?: number
  finalTs?: number
  errorTs?: number
  scanned: number
  total: number
}

interface DetailState {
  taskId: string
  laneKey: string
  status: 'loading' | 'ready' | 'error'
  milestones?: LaneMilestones
  error?: string
}

function validEventTs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** 事件 → 里程碑（首条匹配事件，最后 final=回复完成，最后 error=出错），有界扫描 */
function toMilestones(events: readonly TaskEvent[], lane: DispatchLane): LaneMilestones {
  const bounded = events.slice(-EVENTS_SCAN_LIMIT)
  const out: LaneMilestones = { scanned: bounded.length, total: Math.max(events.length, lane.eventCount) }
  for (const event of bounded) {
    if (!validEventTs(event?.ts)) continue
    if (lane.runId && event.execution?.runId && lane.runId !== event.execution.runId) continue
    if (lane.startedAt && event.ts < lane.startedAt) continue
    if (out.firstTs === undefined) out.firstTs = event.ts
    if (event.kind === 'final') out.finalTs = event.ts
    if (event.kind === 'error') out.errorTs = event.ts
  }
  return out
}

function usageText(lane: DispatchLane): string {
  if (lane.usageTotal === null) return '用量未知'
  const base = `${fmtTokens(lane.usageTotal)} Token`
  return lane.usageCostUsd !== null && lane.usageCostUsd > 0 ? `${base} · $${lane.usageCostUsd.toFixed(4)}` : base
}

function roleLabel(lane: DispatchLane): string {
  if (lane.role === 'root') return lane.parentTaskId ? '子单' : '领队'
  return lane.workerIndex !== undefined ? `队员 ${lane.workerIndex}` : '队员'
}

function durationParts(lane: DispatchLane): Array<{ kind: 'queue' | 'run' | 'wait'; label: string; ms: number }> {
  const parts: Array<{ kind: 'queue' | 'run' | 'wait'; label: string; ms: number }> = []
  if (lane.queueMs !== null && lane.queueMs > 0) parts.push({ kind: 'queue', label: '排队', ms: lane.queueMs })
  if (lane.runMs !== null && lane.runMs > 0) parts.push({ kind: 'run', label: '执行', ms: lane.runMs })
  if (lane.waitMs !== null && lane.waitMs > 0) parts.push({ kind: 'wait', label: '等待交付', ms: lane.waitMs })
  return parts
}

function trackLabel(lane: DispatchLane): string {
  const parts = durationParts(lane).map((p) => `${p.label} ${fmtDuration(p.ms)}`)
  return `${roleLabel(lane)} · ${lane.title}：${parts.length > 0 ? parts.join('，') : '时间戳缺失或倒序，时长不可信'}`
}

/**
 * 派单泳道（最近一次执行）。props：
 * - rootTask 任务树根：不在 tasks 清单时兜底并入，保证泳道树完整；
 * - task 聚焦任务（泳道树根），tasks 家族任务清单；只看对应任务树；
 * - onOpenTask 保持导航/打开任务能力，缺省时任务名渲染为静态文本。
 */
export const DispatchTimeline = memo(function DispatchTimeline({
  rootTask,
  runs,
  task,
  tasks,
  onOpenTask
}: {
  rootTask: Task
  runs?: readonly Run[]
  task: Task
  tasks?: readonly Task[]
  onOpenTask?: (id: string) => void
}) {
  const familyTasks = useMemo(() => {
    const list = tasks ?? []
    return list.some((candidate) => candidate.id === rootTask.id) ? list : [...list, rootTask]
  }, [tasks, rootTask])
  const [tick, setTick] = useState(0)
  const model = useMemo(() => buildDispatchTimeline(task, familyTasks, Date.now(), runs), [task, familyTasks, runs, tick])
  const live = model?.lanes.some((lane) => lane.state === 'pending' || lane.state === 'active' || lane.state === 'awaiting')
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setTick((n) => n + 1), 5000)
    return () => clearInterval(timer)
  }, [live])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<DetailState | null>(null)
  const milestonesCacheRef = useRef(new Map<string, LaneMilestones>())
  const reqSeqRef = useRef(0)
  // 组件卸载后迟到响应一律丢弃
  useEffect(() => () => {
    reqSeqRef.current += 1
  }, [])

  const readTaskEvents = useCallback((lane: DispatchLane): Promise<TaskEvent[]> => {
    const fn = bridge?.tasks?.events
    if (typeof fn !== 'function') return Promise.reject(new Error('当前运行环境不支持读取任务事件'))
    return fn.call(bridge.tasks, lane.taskId, Math.max(0, (lane.eventCount || 0) - EVENTS_SCAN_LIMIT))
  }, [])

  const expandedLane = useMemo(
    () => (model && expandedId ? model.lanes.find((lane) => lane.taskId === expandedId) ?? null : null),
    [model, expandedId]
  )
  const expandedLaneRef = useRef<DispatchLane | null>(null)
  expandedLaneRef.current = expandedLane

  const requestDetail = useCallback((lane: DispatchLane, seq: number) => {
    setDetail({ taskId: lane.taskId, laneKey: lane.roundKey, status: 'loading' })
    readTaskEvents(lane).then((events) => {
      if (reqSeqRef.current !== seq) return // 迟到响应：已切换/收起/新轮次，丢弃
      const milestones = toMilestones(events, lane)
      if (milestonesCacheRef.current.size >= EVENTS_CACHE_LIMIT) milestonesCacheRef.current.clear()
      if (lane.state === 'done') milestonesCacheRef.current.set(`${lane.taskId}@${lane.roundKey}`, milestones)
      setDetail({ taskId: lane.taskId, laneKey: lane.roundKey, status: 'ready', milestones })
    }, (cause) => {
      if (reqSeqRef.current !== seq) return
      setDetail({ taskId: lane.taskId, laneKey: lane.roundKey, status: 'error', error: cause instanceof Error ? cause.message : String(cause) })
    })
  }, [readTaskEvents])

  const closeLane = useCallback(() => {
    reqSeqRef.current += 1
    setExpandedId(null)
    setDetail(null)
  }, [])

  const openLane = useCallback((lane: DispatchLane) => {
    const seq = ++reqSeqRef.current
    setExpandedId(lane.taskId)
    const cached = milestonesCacheRef.current.get(`${lane.taskId}@${lane.roundKey}`)
    if (cached) {
      setDetail({ taskId: lane.taskId, laneKey: lane.roundKey, status: 'ready', milestones: cached })
      return
    }
    requestDetail(lane, seq)
  }, [requestDetail])

  const toggleLane = useCallback((lane: DispatchLane) => {
    if (expandedLaneRef.current?.taskId === lane.taskId) closeLane()
    else openLane(lane)
  }, [closeLane, openLane])

  const retryLane = useCallback(() => {
    const lane = expandedLaneRef.current
    if (!lane) return
    requestDetail(lane, ++reqSeqRef.current)
  }, [requestDetail])

  // 展开行进入新轮次（追问覆盖 startedAt / 清空 endedAt·delegateDeliveredAt → roundKey 变化）：
  // 旧详情立即失效并自动重读，读起期间 loading，不与旧响应串线（seq 隔离）。
  useEffect(() => {
    if (!expandedLane || !detail || detail.taskId !== expandedLane.taskId) return
    if (detail.laneKey === expandedLane.roundKey) return
    requestDetail(expandedLane, ++reqSeqRef.current)
  }, [expandedLane, detail, requestDetail])

  if (!model) return null // 无派单时不占位

  const { lanes, window } = model

  return (
    <section className="dtl" aria-label="派单泳道（最近一次执行）">
      <header className="dtl-head">
        <h3 className="dtl-title">派单泳道</h3>
        <span className="dtl-sub">最近一次执行</span>
      </header>

      <div className="dtl-legend">
        <span className="dtl-legend-item"><i className="dtl-dot dtl-dot--queue" aria-hidden="true" />排队</span>
        <span className="dtl-legend-item"><i className="dtl-dot dtl-dot--run" aria-hidden="true" />执行</span>
        <span className="dtl-legend-item"><i className="dtl-dot dtl-dot--wait" aria-hidden="true" />等待交付</span>
      </div>

      {window && (
        <div className="dtl-axis" aria-hidden="true">
          <span className="dtl-axis-tick">{formatAxisOffset(0)}</span>
          <span className="dtl-axis-tick">{formatAxisOffset(window.spanMs / 2)}</span>
          <span className="dtl-axis-tick">{formatAxisOffset(window.spanMs)}</span>
        </div>
      )}

      <div className="dtl-rows">
        {lanes.map((lane) => {
          const isExpanded = expandedId === lane.taskId
          const rowDetail = detail && detail.taskId === lane.taskId && detail.laneKey === lane.roundKey && isExpanded ? detail : null
          const parts = durationParts(lane)
          return (
            <div key={lane.taskId} className={`dtl-row is-${lane.state}${lane.depth > 0 ? ' is-nested' : ''}`} data-depth={lane.depth}>
              <div className="dtl-row-head">
                {onOpenTask ? (
                  <button
                    type="button"
                    className="dtl-open"
                    title={`打开任务：${lane.title}`}
                    onClick={() => onOpenTask(lane.taskId)}
                  >
                    <span className={`dtl-role dtl-role--${lane.role}`}>{roleLabel(lane)}</span>
                    <span className="dtl-name">{lane.title}</span>
                  </button>
                ) : (
                  <span className="dtl-open is-static">
                    <span className={`dtl-role dtl-role--${lane.role}`}>{roleLabel(lane)}</span>
                    <span className="dtl-name">{lane.title}</span>
                  </span>
                )}
                <span className={`dtl-usage${lane.usageTotal === null ? ' is-unknown' : ''}`}>{usageText(lane)}</span>
                <span className={`dtl-state dtl-state--${lane.state}`}>{DISPATCH_LANE_STATE_LABELS[lane.state]}</span>
                <button
                  type="button"
                  className="dtl-toggle"
                  aria-expanded={isExpanded}
                  aria-controls={`dtl-detail-${lane.taskId}`}
                  aria-label={`${isExpanded ? '收起' : '展开'} ${lane.title} 的泳道详情`}
                  onClick={() => toggleLane(lane)}
                >
                  {isExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                </button>
              </div>

              <div className="dtl-track" role="img" aria-label={trackLabel(lane)}>
                {window && lane.segments.map((segment, index) => {
                  const left = axisPercent(window, segment.start)
                  const right = axisPercent(window, segment.end)
                  if (left === null || right === null) return null
                  return (
                    <i
                      key={`${segment.kind}-${index}`}
                      className={`dtl-seg dtl-seg--${segment.kind}`}
                      style={{ left: `${left}%`, width: `${Math.max(right - left, 0.5)}%` }}
                    />
                  )
                })}
              </div>

              <div id={`dtl-detail-${lane.taskId}`} className="dtl-detail" hidden={!isExpanded}>
                {isExpanded && (
                  <>
                    {parts.length > 0 ? (
                      <div className="dtl-durations">
                        {parts.map((p) => (
                          <span key={p.kind} className={`dtl-duration dtl-duration--${p.kind}`}>{p.label} {fmtDuration(p.ms)}</span>
                        ))}
                      </div>
                    ) : (
                      <p className="dtl-duration is-warn">时间戳缺失或倒序，无法计算可靠时长。</p>
                    )}
                    {rowDetail?.status === 'loading' && <p className="dtl-events is-loading">读取事件中…</p>}
                    {rowDetail?.status === 'error' && (
                      <p className="dtl-events is-error">
                        <span className="dtl-events-error-text">事件读取失败：{rowDetail.error}</span>
                        <button type="button" className="dtl-retry" onClick={retryLane}>重试</button>
                      </p>
                    )}
                    {rowDetail?.status === 'ready' && rowDetail.milestones && (
                      rowDetail.milestones.firstTs === undefined ? (
                        <p className="dtl-events is-empty">暂无事件记录</p>
                      ) : (
                        <p className="dtl-events">
                          {rowDetail.milestones.firstTs !== undefined && (
                            <span className="dtl-event">{fmtClockTime(rowDetail.milestones.firstTs)} 首条事件</span>
                          )}
                          {rowDetail.milestones.finalTs !== undefined && (
                            <span className="dtl-event">{fmtClockTime(rowDetail.milestones.finalTs)} 回复完成</span>
                          )}
                          {rowDetail.milestones.errorTs !== undefined && (
                            <span className="dtl-event is-err">{fmtClockTime(rowDetail.milestones.errorTs)} 出错</span>
                          )}
                          {rowDetail.milestones.total > rowDetail.milestones.scanned && (
                            <span className="dtl-event is-truncated">仅查看最近 {rowDetail.milestones.scanned} 条任务事件</span>
                          )}
                        </p>
                      )
                    )}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>

      <footer className="dtl-note">展开单行才读取事件。追问会覆盖执行时间，最近 4 次尝试未记录各自的结束时间。追问或重试时隐藏排队段，用量按任务累计。</footer>
    </section>
  )
})
