// 本任务专项咨询记录条。
import { MessageSquare, Square } from 'lucide-react'
import type { ConsultRecord } from '../../../../shared/consult'
import { ElapsedTime } from '../../ui/ElapsedTime'

interface ConsultStripProps {
  focusedConsults: ConsultRecord[]
  pinnedSplitId: string | null
  pinConsultSplit: (consultId: string, parentTaskId: string, title: string) => void
  cancellingConsultIds: ReadonlySet<string>
  handleCancelConsult: (consultId: string) => Promise<void>
}

export function ConsultStrip({
  focusedConsults, pinnedSplitId, pinConsultSplit, cancellingConsultIds, handleCancelConsult
}: ConsultStripProps) {
  return (
    <div className="wb-consult-strip" role="region" aria-label="本任务专项咨询记录">
      <div className="wb-consult-strip-inner">
        <span className="wb-consult-strip-label">专项咨询</span>
        {focusedConsults.map((item) => {
          const pinned = pinnedSplitId === `consult:${item.id}`
          const isLive = item.status === 'running'
          const isPending = item.status === 'pending_confirm'
          const toneCls = isLive ? 'is-running' : isPending ? 'is-pending' : `is-${item.status}`
          return (
            <span key={item.id} className="wb-consult-chip-group">
              <button
                type="button"
                className={`wb-consult-chip ${toneCls}${pinned ? ' is-pinned' : ''}`}
                title={item.reason ? `${item.targetAgentName} · ${item.reason}（点击分屏查看）` : `点击分屏查看与 ${item.targetAgentName} 的咨询`}
                onClick={() => pinConsultSplit(item.id, item.parentTaskId, `咨询 · ${item.targetAgentName}`)}
              >
                {isLive && <span className="consult-pulse-dot" aria-hidden="true" />}
                <MessageSquare size={11} aria-hidden="true" />
                <span>
                  {isLive
                    ? <>正在咨询 {item.targetAgentName} · <ElapsedTime startedAt={item.createdAt} running fallback="0s" /></>
                    : isPending
                      ? `${item.targetAgentName} · 待确认`
                      : item.status === 'done'
                        ? `${item.targetAgentName} · 已回复（${item.rounds.length} 轮）`
                        : item.status === 'rejected'
                          ? `${item.targetAgentName} · 已跳过`
                          : item.status === 'cancelled'
                            ? `${item.targetAgentName} · 已中止`
                            : `${item.targetAgentName} · 失败`}
                </span>
                {pinned && <span className="wb-consult-chip-flag">分屏中</span>}
              </button>
              {(isLive || isPending) && (
                <button
                  type="button"
                  className="wb-consult-chip-stop"
                  disabled={cancellingConsultIds.has(item.id)}
                  title={cancellingConsultIds.has(item.id) ? '正在停止这条咨询…' : `中止向 ${item.targetAgentName} 的咨询（不停止主任务）`}
                  aria-label={`停止咨询 ${item.targetAgentName}`}
                  onClick={() => void handleCancelConsult(item.id)}
                >
                  <Square size={9} aria-hidden="true" />
                </button>
              )}
            </span>
          )
        })}
      </div>
    </div>
  )
}
