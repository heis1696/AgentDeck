import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Hourglass } from 'lucide-react'
import type { MonitorEventFileClue, MonitorEventLiveness, TaskBackgroundWait } from '../../../../shared/types'
import { fmtClockTime, fmtDuration } from '../../api'

/** 清单最多展开 5 条，超出折叠为「+N 个」（等待栏不挤占时间线阅读区） */
const MAX_VISIBLE_TASKS = 5
const DEFAULT_STALE_WARN_MS = 5 * 60 * 1000

export function formatMonitorBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function shortPathTail(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 1) return filePath
  const sep = filePath.includes('\\') ? '\\' : '/'
  return `…${sep}${parts[parts.length - 1]}`
}

function renderLivenessBadge(liveness: MonitorEventLiveness | undefined) {
  if (!liveness) return null
  if (liveness === 'alive') return <span className="bg-wait-liveness is-alive">存活</span>
  if (liveness === 'unknown') return <span className="bg-wait-liveness is-unknown">存活未知</span>
  return <span className="bg-wait-liveness is-dead">已停</span>
}

/** 独立输出文件线索区：在视觉与 DOM 结构上严格分离于「存活未知」，绝不把文件线索写成存活或完成 */
export function BackgroundFileClue({ clue }: { clue: MonitorEventFileClue }) {
  const bytesText = clue.exists ? formatMonitorBytes(clue.bytes) : ''
  return (
    <div className="bg-wait-clue">
      <div className="bg-wait-clue-head">
        <span className="bg-wait-clue-tag">输出文件线索（不代表进程存活）</span>
        {clue.exists ? (
          <>
            {clue.hasNewOutput === true && <span className="bg-wait-clue-fresh">检测到新增输出</span>}
            {clue.hasNewOutput === false && <span className="bg-wait-clue-stale">暂无新增输出</span>}
            {bytesText && <span className="bg-wait-bytes">{bytesText}</span>}
          </>
        ) : (
          <span className="bg-wait-clue-missing">文件不存在或不可读</span>
        )}
        <span className="bg-wait-clue-path" title={clue.outputPath}>{shortPathTail(clue.outputPath)}</span>
      </div>
      {clue.exists && clue.tailPreview && (
        <div className="bg-wait-clue-tail" title={clue.tailPreview}>{clue.tailPreview}</div>
      )}
    </div>
  )
}

/**
 * 后台任务等待横幅（三态统一容器）：
 * - in-turn：回合内关联后台任务运行中，仅只读观测，严禁提前渲染跳过按钮；
 * - post-turn（默认）：回合结束等待回调，支持静默预警与「跳过等待并按当前回复完成」；
 * - orphaned：重启后失管孤儿未知态，固定「存活未知」并与输出文件线索独立分区，提供「已知晓，收起提示」。
 *
 * - role="status" + aria-live="polite"：出现时读屏播报，但不抢焦点。
 */
export function BackgroundWaitBanner({ wait, onCompleteNow, busy = false, compact = false, staleWarnMs = DEFAULT_STALE_WARN_MS }: {
  wait: TaskBackgroundWait
  onCompleteNow?: () => void
  busy?: boolean
  /** 窄栏（WorkerPane Dock）紧凑态标记；窄栏样式由 dock.css 的 .worker-pane .bg-wait-banner 落地 */
  compact?: boolean
  staleWarnMs?: number
}) {
  const phase = wait.phase ?? 'post-turn'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (phase === 'orphaned') return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [phase])

  const silentMs = Math.max(0, now - wait.lastActivityAt)
  const stale = phase === 'post-turn' && (wait.progress === 'stalled' || wait.progress === 'quiet' || silentMs >= staleWarnMs)
  const elapsedMs = Math.max(0, now - wait.since)
  const visible = wait.tasks.slice(0, MAX_VISIBLE_TASKS)
  const overflow = wait.tasks.length - visible.length

  const phaseCls = phase === 'in-turn'
    ? ' is-in-turn'
    : phase === 'orphaned'
      ? ' is-orphaned'
      : stale
        ? ' is-stale'
        : ''
  const canSkipTurn = phase === 'post-turn' && Boolean(wait.canCompleteNow && onCompleteNow)
  const canDismissOrphaned = phase === 'orphaned' && Boolean(onCompleteNow)
  const sinceClock = wait.since > 0 ? fmtClockTime(wait.since) : ''

  return (
    <div className={`bg-wait-banner${phaseCls}${compact ? ' is-compact' : ''}`} role="status" aria-live="polite">
      <div className="bg-wait-info">
        <div className="bg-wait-head">
          {phase === 'in-turn' ? (
            <>
              <span className="bg-wait-title"><Hourglass size={13} aria-hidden="true" /> 工具执行中 · 关联后台任务运行中</span>
              <span className="bg-wait-count">{wait.tasks.length} 个在跑</span>
              <span className="bg-wait-elapsed" aria-hidden="true">已观测 {fmtDuration(elapsedMs) || '0s'}</span>
              <span className="bg-wait-phase-note">· 回合结束后可操作跳过</span>
            </>
          ) : phase === 'orphaned' ? (
            <>
              <span className="bg-wait-title"><AlertTriangle size={13} aria-hidden="true" /> 重启后失管 · 后台任务状态未知</span>
              <span className="bg-wait-count">{wait.tasks.length} 个失管</span>
              {sinceClock && <span className="bg-wait-elapsed" aria-hidden="true">起于 {sinceClock}</span>}
              <span className="bg-wait-phase-note">· 原执行进程已退出，失去管理关系（不代表已死或已完成）</span>
            </>
          ) : (
            <>
              <span className="bg-wait-title"><Hourglass size={13} aria-hidden="true" /> 等待后台任务回调</span>
              <span className="bg-wait-count">{wait.tasks.length} 个在跑</span>
              <span className="bg-wait-elapsed" aria-hidden="true">已等待 {fmtDuration(elapsedMs) || '0s'}</span>
              {stale && <span className="bg-wait-stale-note">· 持续 {fmtDuration(silentMs)} 无新输出，若为残留进程可直接跳过完成</span>}
            </>
          )}
        </div>
        <ul className="bg-wait-list">
          {visible.map((item) => {
            const bytesText = formatMonitorBytes(item.outputBytes)
            return (
              <li key={item.taskId} className="bg-wait-item">
                <div className="bg-wait-item-main">
                  <span className="bg-wait-kind">{item.kind ?? 'other'}</span>
                  <span className="bg-wait-label" title={item.command || item.label}>{item.label}</span>
                  {phase === 'orphaned'
                    ? <span className="bg-wait-liveness is-unknown">存活未知</span>
                    : renderLivenessBadge(item.liveness)}
                  {phase !== 'orphaned' && bytesText && <span className="bg-wait-bytes">{bytesText}</span>}
                </div>
                {phase === 'orphaned' && item.fileClue && <BackgroundFileClue clue={item.fileClue} />}
              </li>
            )
          })}
          {overflow > 0 && (
            <li className="bg-wait-item">
              <div className="bg-wait-item-main">
                <span className="bg-wait-label">+{overflow} 个</span>
              </div>
            </li>
          )}
        </ul>
      </div>
      {canSkipTurn && (
        <div className="bg-wait-actions">
          <button type="button" className="btn" disabled={busy} aria-label="跳过等待并按当前回复完成" onClick={onCompleteNow}>
            <Check size={13} aria-hidden="true" />{busy ? '正在收尾…' : '跳过等待并按当前回复完成'}
          </button>
        </div>
      )}
      {canDismissOrphaned && (
        <div className="bg-wait-actions">
          <button type="button" className="btn" disabled={busy} aria-label="确认已知晓并收起失管后台任务提示" onClick={onCompleteNow}>
            <Check size={13} aria-hidden="true" />{busy ? '处理中…' : '已知晓，收起提示'}
          </button>
        </div>
      )}
    </div>
  )
}
