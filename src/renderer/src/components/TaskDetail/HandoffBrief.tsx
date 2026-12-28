// 可折叠的派单指令 / 队长转接 / 交接摘要。
import { ChevronDown } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { Markdown } from '../Markdown'

interface HandoffBriefProps {
  isChildView: boolean
  focusedTask: Task
}

export function HandoffBrief({
  isChildView, focusedTask
}: HandoffBriefProps) {
  return (
    <details className="wb-handoff-brief">
      <summary className="wb-handoff-summary">
        <span className="wb-handoff-tag">
          {isChildView
            ? (focusedTask.investigation ? '只读调查指令' : '派单指令')
            : focusedTask.transfer
              ? '队长转接'
              : focusedTask.relayMode === 'context'
                ? '同阶段续做'
                : '交接摘要'}
        </span>
        <span className="wb-handoff-meta">{focusedTask.transfer ? `${focusedTask.transfer.fromAgentName || focusedTask.transfer.fromBackend} → ${focusedTask.transfer.toAgentName || focusedTask.transfer.toBackend}` : focusedTask.backend}{focusedTask.thinking ? ` · 思考:${focusedTask.thinking}` : ''}</span>
        <span className="wb-handoff-preview">{focusedTask.prompt.replace(/\s+/g, ' ').slice(0, 120)}</span>
        <ChevronDown size={12} className="wb-handoff-caret" aria-hidden="true" />
      </summary>
      <div className="wb-handoff-body">
        <Markdown text={focusedTask.prompt} parseProtocolTags={false} />
        {focusedTask.handoff && <div className="wb-handoff-packet"><strong>交接上下文包</strong><Markdown text={focusedTask.handoff} parseProtocolTags={false} /></div>}
      </div>
    </details>
  )
}
