import { Check, ChevronRight, CircleHelp, Diamond, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { TaskEvent } from '../../../../shared/types'
import { fmtClockTime, fmtFullTime } from '../../api'
import { ChatText } from '../ChatResources'
import { describeTool, toolLogData, toolSnapshotText } from './toolPresentation'

const phases = {
  started: { icon: Diamond, label: '发起' },
  success: { icon: Check, label: '成功' },
  failed: { icon: X, label: '失败' },
  unknown: { icon: CircleHelp, label: '结果未知' }
}

export function ToolLogLine({ event, resolvedName, editBadge }: { event: TaskEvent; resolvedName?: string; editBadge?: ReactNode }) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const tool = describeTool(resolvedName ?? event.text)
  const { phase, ok, args, preview, durationMs } = toolLogData(event)
  const state = phase === 'started' ? 'started'
    : phase === 'result' && ok === true ? 'success'
    : phase === 'result' && ok === false ? 'failed' : 'unknown'
  const { icon: Icon, label } = phases[state]
  const argText = toolSnapshotText(args)
  const previewText = toolSnapshotText(preview)
  const primary = state === 'started' ? argText || previewText : previewText || argText
  const excerpt = primary.trimStart().slice(0, 180).replace(/\s+/g, ' ')
  const caption = state === 'failed' ? excerpt || tool.source : tool.source || excerpt
  const hasDetails = Boolean(tool.rawName || argText || previewText)
  const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) ? `${Math.round(durationMs)}ms` : ''
  return (
    <div className={`log-line ${phase === 'result' ? 'tool-result' : 'tool'} tool-log-line is-${tool.kind}${state === 'failed' ? ' is-fail' : ''}`} data-tool-state={state}>
      <time className="ts" title={fmtFullTime(event.ts) || undefined}>{fmtClockTime(event.ts)}</time>
      <Icon size={13} className="log-ico" aria-hidden="true" />
      <b className="log-name" title={tool.label}>{tool.label}</b>
      <span className="tool-log-meta">
        <span className="tool-log-state">{label}</span>
        {duration && <span className="log-dur">{duration}</span>}
        {tool.kind === 'mcp' && <span className="tool-chip is-mcp">MCP</span>}
      </span>
      {hasDetails && (
        <details className="tool-log-detail" onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
          <summary title={caption || '工具详情'}>
            <ChevronRight size={12} className="tool-log-caret" aria-hidden="true" />
            <span>{caption && caption !== tool.source ? <ChatText text={caption} /> : caption || '工具详情'}</span>
          </summary>
          <dl className="tool-log-snapshot">
            {tool.source && tool.source !== caption && <><dt>MCP 来源</dt><dd>{tool.source}</dd></>}
            {tool.rawName && <><dt>工具原名</dt><dd><code>{tool.rawName}</code></dd></>}
            {argText && <><dt>参数快照</dt><dd><code>{detailsOpen ? <ChatText text={argText} /> : argText}</code></dd></>}
            {previewText && <><dt>结果预览</dt><dd><code>{detailsOpen ? <ChatText text={previewText} /> : previewText}</code></dd></>}
          </dl>
        </details>
      )}
      {editBadge && <div className="tool-log-edit">{editBadge}</div>}
    </div>
  )
}
