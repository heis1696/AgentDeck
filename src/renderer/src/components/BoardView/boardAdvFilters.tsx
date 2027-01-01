// 看板工具栏第 3 行（可折叠）：多维组合筛选——优先级 / 队员 / CLI 后端 / 工作区 / 标签 / 仅置顶 / 仅待关注。
import { X } from 'lucide-react'
import type { IssuePriority } from '../../../../shared/types'
import { PRIORITY_LABELS, PRIORITY_ORDER, isAdvFilterActive } from '../board/boardFilters'
import type { BoardAdvFilters } from '../board/boardFilters'

/** 多维组合筛选行；全部走稳定标识（priority / agentId / backend / workdir / labels / pinned）。 */
export function BoardAdvFilters({ advFilters, patchAdvFilters, agentOptions, backendOptions, workdirOptions, labelOptions, advSummary, clearAdvOnly }: {
  advFilters: BoardAdvFilters
  patchAdvFilters: (patch: Partial<BoardAdvFilters>) => void
  agentOptions: { value: string; label: string }[]
  backendOptions: { value: string; label: string }[]
  workdirOptions: { value: string; label: string }[]
  labelOptions: { value: string; label: string }[]
  advSummary: string
  clearAdvOnly: () => void
}) {
  return (
    <div className="board-adv-filters" data-adv-filters="true" role="group" aria-label="多维组合筛选">
      <label className="board-adv-field">
        <span>优先级</span>
        <select
          data-filter-dim="priority"
          aria-label="按优先级筛选"
          className={advFilters.priority !== 'all' ? 'is-set' : ''}
          value={advFilters.priority}
          onChange={(event) => patchAdvFilters({ priority: event.target.value as IssuePriority | 'all' })}
        >
          <option value="all">全部</option>
          {PRIORITY_ORDER.map((priority) => <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>)}
        </select>
      </label>
      {agentOptions.length > 0 && (
        <label className="board-adv-field">
          <span>队员</span>
          <select
            data-filter-dim="agentId"
            aria-label="按队员筛选"
            className={advFilters.agentId !== 'all' ? 'is-set' : ''}
            value={advFilters.agentId}
            onChange={(event) => patchAdvFilters({ agentId: event.target.value })}
          >
            <option value="all">全部</option>
            <option value="">（未指定队员）</option>
            {agentOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      )}
      {backendOptions.length > 1 && (
        <label className="board-adv-field">
          <span>后端</span>
          <select
            data-filter-dim="backend"
            aria-label="按 CLI 后端筛选"
            className={advFilters.backend !== 'all' ? 'is-set' : ''}
            value={advFilters.backend}
            onChange={(event) => patchAdvFilters({ backend: event.target.value })}
          >
            <option value="all">全部</option>
            {backendOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      )}
      {workdirOptions.length > 1 && (
        <label className="board-adv-field">
          <span>工作区</span>
          <select
            data-filter-dim="workdir"
            aria-label="按工作区筛选"
            className={advFilters.workdir !== 'all' ? 'is-set' : ''}
            value={advFilters.workdir}
            onChange={(event) => patchAdvFilters({ workdir: event.target.value })}
          >
            <option value="all">全部</option>
            {workdirOptions.map((option) => <option key={option.value} value={option.value} title={option.value || undefined}>{option.label}</option>)}
          </select>
        </label>
      )}
      {labelOptions.length > 0 && (
        <label className="board-adv-field">
          <span>标签</span>
          <select
            data-filter-dim="label"
            aria-label="按标签筛选"
            className={advFilters.label !== 'all' ? 'is-set' : ''}
            value={advFilters.label}
            onChange={(event) => patchAdvFilters({ label: event.target.value })}
          >
            <option value="all">全部</option>
            {labelOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      )}
      <button
        type="button"
        className={`board-toggle-chip${advFilters.pinnedOnly ? ' is-on' : ''}`}
        aria-pressed={advFilters.pinnedOnly}
        data-filter-pinned-only="true"
        title="只看置顶 / 挂起的 Issue"
        onClick={() => patchAdvFilters({ pinnedOnly: !advFilters.pinnedOnly })}
      >
        <span className="board-toggle-dot" aria-hidden="true" />
        <span>仅置顶</span>
      </button>
      <button
        type="button"
        className={`board-toggle-chip${advFilters.attentionOnly ? ' is-on' : ''}`}
        aria-pressed={advFilters.attentionOnly}
        data-filter-attention-only="true"
        title="只看待关注任务：失败 / 停放待放行 / 有待回答的提问（与导航看板 tab 红点数字同口径）"
        onClick={() => patchAdvFilters({ attentionOnly: !advFilters.attentionOnly })}
      >
        <span className="board-toggle-dot" aria-hidden="true" />
        <span>仅待关注</span>
      </button>
      {isAdvFilterActive(advFilters) && (
        <button type="button" className="board-filter-reset" data-filter-clear="true" title={`清空本行筛选（生效：${advSummary}）；保留时间范围与搜索词`} onClick={clearAdvOnly}>
          <X size={12} /> 清空
        </button>
      )}
    </div>
  )
}
