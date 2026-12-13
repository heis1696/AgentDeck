import { useEffect, useState } from 'react'
import { Check, Hourglass } from 'lucide-react'
import type { TaskBackgroundWait } from '../../../../shared/types'
import { fmtDuration } from '../../api'

/** 清单最多展开 5 条，超出折叠为「+N 个」（等待栏不挤占时间线阅读区） */
const MAX_VISIBLE_TASKS = 5
const DEFAULT_STALE_WARN_MS = 5 * 60 * 1000

/**
 * 后台任务等待横幅：CLI 暂时完成会话等后台任务回调时，平台已与执行者断开通信、
 * 任务看似「没动静」，这里把还在跑的后台任务、等待时长与静默预警一次说清，
 * 并给出一键跳过（按当前回复正常完成，替代暴力取消整单丢交付）。
 *
 * - 每秒刷新 now（与 PermissionPrompt 同款），等待时长实时走字；
 * - 静默预警：距最近一次任一后台任务进展超过 staleWarnMs（默认 5 分钟，可覆写便于测试）
 *   时加深横幅并提示「若为残留进程可直接跳过完成」；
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
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const silentMs = Math.max(0, now - wait.lastActivityAt)
  const stale = silentMs >= staleWarnMs
  const visible = wait.tasks.slice(0, MAX_VISIBLE_TASKS)
  const overflow = wait.tasks.length - visible.length
  const canComplete = Boolean(wait.canCompleteNow && onCompleteNow)
  return (
    <div className={`bg-wait-banner${stale ? ' is-stale' : ''}${compact ? ' is-compact' : ''}`} role="status" aria-live="polite">
      <div className="bg-wait-info">
        <div className="bg-wait-head">
          <span className="bg-wait-title"><Hourglass size={13} aria-hidden="true" /> 等待后台任务回调</span>
          <span className="bg-wait-count">{wait.tasks.length} 个在跑</span>
          <span className="bg-wait-elapsed" aria-hidden="true">已等待 {fmtDuration(Math.max(0, now - wait.since))}</span>
          {stale && <span className="bg-wait-stale-note">· 持续 {fmtDuration(silentMs)} 无新输出，若为残留进程可直接跳过完成</span>}
        </div>
        <ul className="bg-wait-list">
          {visible.map((item) => (
            <li key={item.taskId} className="bg-wait-item">
              <span className="bg-wait-kind">{item.kind ?? 'other'}</span>
              <span className="bg-wait-label" title={item.command || item.label}>{item.label}</span>
            </li>
          ))}
          {overflow > 0 && <li className="bg-wait-item"><span className="bg-wait-label">+{overflow} 个</span></li>}
        </ul>
      </div>
      {canComplete && (
        <div className="bg-wait-actions">
          <button type="button" className="btn" disabled={busy} aria-label="跳过等待并按当前回复完成" onClick={onCompleteNow}>
            <Check size={13} aria-hidden="true" />{busy ? '正在收尾…' : '跳过等待并按当前回复完成'}
          </button>
        </div>
      )}
    </div>
  )
}
