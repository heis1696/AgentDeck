// 工作区页签栏：历史、变更、任务交付页签、对比入口与当前 HEAD。
import { Files, GitCompareArrows, GitGraph, PackageCheck } from 'lucide-react'
import type { GitIntegrationsData, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { GitTooltip } from '../GitTooltip'
import { changeCount } from './model'
import type { useViewState } from './useViewState'

type ViewState = ReturnType<typeof useViewState>

export function Modebar({ status, reviews, pendingIntegrationCount, multiRepoOpen, compareState, mode, showDeliveries, invalidateStash, setCompareState, setCompareFile, setMultiRepoOpen, setBlameTarget, setMode, busy, openCompare, checking, dir }: Pick<ViewState, 'compareState' | 'mode' | 'setCompareState' | 'setCompareFile' | 'setBlameTarget' | 'setMode'> & {
  status?: GitWorkbenchStatus
  reviews?: GitIntegrationsData
  pendingIntegrationCount: number
  multiRepoOpen: boolean
  showDeliveries: () => void
  invalidateStash: () => number
  setMultiRepoOpen: (open: boolean) => void
  busy: boolean
  openCompare: () => void
  checking: boolean
  dir: string
}) {
  const tabs = [
    ['log', GitGraph, '提交历史', undefined, '查看分支拓扑图、提交记录与历史文件差异'],
    ['working-tree', Files, '工作区变更', status ? changeCount(status) : 0, '筛选待暂存与已暂存文件、编写说明并提交'],
    ['integrations', PackageCheck, '任务交付', reviews ? pendingIntegrationCount : undefined, '查看任务交付的核对结论，合入改动或清理分支与工作树']
  ] as const

  return <div className="gw-modebar">
    <div className="gw-tabs">
      {tabs.map(([key, TabIcon, title, count, desc]) => <GitTooltip key={key} title={title} desc={desc}>
        <button className={`gw-tab${!multiRepoOpen && !compareState && mode === key ? ' active' : ''}`}
          aria-pressed={!multiRepoOpen && !compareState && mode === key}
          onClick={() => { if (key === 'integrations') { showDeliveries(); return } invalidateStash(); setCompareState(null); setCompareFile(undefined); setMultiRepoOpen(false); setBlameTarget(null); setMode(key) }}><TabIcon size={15} strokeWidth={1.75} aria-hidden="true" />{title}{count !== undefined && <span className={`badge${key === 'integrations' && count > 0 ? ' has-pending' : ''}`}>{count}</span>}</button>
      </GitTooltip>)}
    </div>
    <GitTooltip title="对比分支或提交" desc="任意对比两个分支、标签或提交哈希之间的全部文件改动，并可让 Agent 一键总结">
      <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-pressed={!!compareState && !multiRepoOpen}
        disabled={busy || !status || status.unborn}
        onClick={() => {
          if (compareState && !multiRepoOpen) { setCompareState(null); setCompareFile(undefined); return }
          openCompare()
        }}><GitCompareArrows size={14} />对比分支/提交</button>
    </GitTooltip>
    <span className="gw-spacer" />
    {checking && <span role="status" className="gw-faint gw-clip">正在检查仓库…</span>}
    {!checking && status && <code className="gw-head-id gw-clip" title={`${dir} · ${status.headSha}`}>{status.detached ? '分离 HEAD' : 'HEAD'} {status.headSha.slice(0, 8)}</code>}
  </div>
}
