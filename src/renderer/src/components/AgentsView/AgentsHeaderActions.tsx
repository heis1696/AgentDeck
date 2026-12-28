// Agent 管理页顶部操作按钮栏组件（导出、批量导入、导入 .md、从描述生成、新建 Agent）。

import { Download, Plus, Sparkles, Upload } from 'lucide-react'
import { bridge } from '../../api'
import type { ListLoadState } from './listHelpers'

export interface AgentsHeaderActionsProps {
  canWriteAgents: boolean
  agentsLoadState: ListLoadState
  bundleBusy: boolean
  onExportAll: () => void
  onImportAll: () => void
  onImportMd: () => void
  onOpenDraft: () => void
  onAddAgent: () => void
}

export function AgentsHeaderActions({
  canWriteAgents,
  agentsLoadState,
  bundleBusy,
  onExportAll,
  onImportAll,
  onImportMd,
  onOpenDraft,
  onAddAgent
}: AgentsHeaderActionsProps) {
  return (
    <>
      {bridge.agents.exportAll && (
        <button className="btn" type="button" onClick={onExportAll} disabled={bundleBusy || agentsLoadState !== 'ready'} title="导出全部 Agent 与分组为一个 JSON 文件，不含 API Key">
          <Download size={14} /> 导出全部
        </button>
      )}
      {bridge.agents.importAllPreview && (
        <button className="btn" type="button" onClick={onImportAll} disabled={bundleBusy || !canWriteAgents} title="从导出的 JSON 文件批量导入 Agent 与分组">
          <Upload size={14} /> 批量导入
        </button>
      )}
      <button className="btn" type="button" onClick={onImportMd} disabled={!canWriteAgents}>
        <Upload size={14} /> 导入 .md
      </button>
      <button className="btn" type="button" onClick={onOpenDraft} disabled={!canWriteAgents}>
        <Sparkles size={14} aria-hidden="true" />
        从描述生成
      </button>
      <button className="btn primary" type="button" onClick={onAddAgent} disabled={!canWriteAgents}>
        <Plus size={14} aria-hidden="true" />
        新建 Agent
      </button>
    </>
  )
}
