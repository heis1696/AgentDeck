// 置顶/挂起条：跨时间范围常驻看板顶部的 Issue 快捷操作（打开 / Fork / 取消置顶）。
import type { Dispatch, SetStateAction } from 'react'
import type { Issue, Task } from '../../../../shared/types'
import { GitFork, Pin, PinOff } from 'lucide-react'
import { ISSUE_STATUS_LABELS } from '../../labels'
import { nodeStatus } from './boardCardMeta'
import type { BoardNode } from './boardTree'

/** 置顶条：置顶 / 挂起的 Issue 列表，Fork 只对非运行中且非会议/办公室/议会的卡开放。 */
export function BoardPinnedStrip({ pinnedNodes, onOpen, setForkTarget, togglePin }: {
  pinnedNodes: BoardNode[]
  onOpen: (id: string) => void
  setForkTarget: Dispatch<SetStateAction<{ task: Task; issue?: Issue } | null>>
  togglePin: (issue: Issue) => void
}) {
  return (
    <section className="board-pinned-strip" aria-label="置顶与挂起的 Issue">
      <div className="board-pinned-head">
        <Pin size={13} aria-hidden="true" />
        <strong>置顶 / 挂起</strong>
        <span className="board-pinned-count">{pinnedNodes.length}</span>
        <span className="board-pinned-hint">跨时间范围常驻顶部并豁免 30 天清理</span>
      </div>
      <div className="board-pinned-list" role="list">
        {pinnedNodes.map((node) => {
          const { task, issue } = node
          if (!issue) return null
          const statusKey = nodeStatus(node)
          const forkable = task.status !== 'running' && !task.officeAgentId && !task.council && !task.meetingId
          return (
            <div key={issue.id} className="board-pin-item" role="listitem">
              <div className="board-pin-item-main">
                <span className={`dot board-col-dot-${statusKey}`} aria-hidden="true" />
                <span className="board-pin-id">{issue.identifier}</span>
                <span className="badge board-pin-status">{ISSUE_STATUS_LABELS[statusKey]}</span>
                <button type="button" className="board-pin-open" onClick={() => onOpen(task.id)} title={issue.title}>
                  {issue.title}
                </button>
              </div>
              {issue.pinNote && <p className="board-pin-note" title={issue.pinNote}>等：{issue.pinNote}</p>}
              <div className="board-pin-actions">
                {forkable && (
                  <button type="button" className="board-pin-btn" onClick={() => setForkTarget({ task, issue })} title="基于当前上下文 Fork 新 Issue">
                    <GitFork size={11} aria-hidden="true" /> Fork
                  </button>
                )}
                <button type="button" className="board-pin-btn" onClick={() => void togglePin(issue)} title="取消置顶" aria-label={`取消置顶 ${issue.identifier}`}>
                  <PinOff size={11} aria-hidden="true" /> 取消置顶
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
