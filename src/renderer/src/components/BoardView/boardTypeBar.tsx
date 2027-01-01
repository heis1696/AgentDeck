// 看板工具栏第 2 行：类型胶囊（带计数与空态弱化）、直白开关、筛选区折叠、配色循环与重置。
import { ChevronDown, X } from 'lucide-react'
import type { Dispatch, SetStateAction } from 'react'
import { CARD_COLOR_LABELS, nextCardColorMode } from '../board/boardFilters'
import type { CardColorMode } from '../board/boardFilters'
import type { TimeScope } from './boardFiltersStorage'
import type { CardKind } from './boardTree'

/** 工具栏第 2 行右簇：直白开关 + 筛选区折叠 + 配色模式，重置永远在末尾。 */
export function BoardTypeBar({ kindCounts, kindFilter, toggleKindFilter, advCount, advOpen, setAdvOpen, advSummary, rootOnly, toggleRootOnly, highlightRelated, setHighlightRelated, cardColor, setCardColor, filtering, timeScope, clearFilters }: {
  kindCounts: Record<CardKind | 'all', number>
  kindFilter: CardKind | 'all'
  toggleKindFilter: (key: CardKind | 'all') => void
  advCount: number
  advOpen: boolean
  setAdvOpen: Dispatch<SetStateAction<boolean>>
  advSummary: string
  rootOnly: boolean
  toggleRootOnly: () => void
  highlightRelated: boolean
  setHighlightRelated: Dispatch<SetStateAction<boolean>>
  cardColor: CardColorMode
  setCardColor: Dispatch<SetStateAction<CardColorMode>>
  filtering: boolean
  timeScope: TimeScope
  clearFilters: () => void
}) {
  return (
    <div className="board-type-bar">
      <div className="board-type-pills" role="group" aria-label="按任务类型筛选">
        {([
          ['all', '全部'],
          ['normal', '普通'],
          ['delegate', '委派'],
          ['handoff', '接力'],
          ['fork', 'Fork'],
          ['goal', '目标'],
          ['meeting', '会议']
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`board-type-pill kind-${key}${kindFilter === key ? ' active' : ''}${kindCounts[key] === 0 && kindFilter !== key && key !== 'all' ? ' is-empty' : ''}`}
            aria-pressed={kindFilter === key}
            onClick={() => toggleKindFilter(key)}
          >
            <span>{label}</span>
            <span className="board-type-count">{kindCounts[key]}</span>
          </button>
        ))}
      </div>

      {/* 第 2 行右簇：直白开关 + 筛选区折叠 + 配色模式，重置永远在末尾 */}
      <div className="board-type-right">
        <button
          type="button"
          className={`board-toggle-chip board-adv-toggle${advCount > 0 ? ' is-on' : ''}`}
          aria-expanded={advOpen}
          data-filter-toggle="true"
          title={advCount > 0 ? `收起 / 展开筛选区（生效：${advSummary}）` : '展开更多筛选：优先级 / 队员 / CLI 后端 / 工作区 / 标签 / 仅置顶 / 仅待关注'}
          onClick={() => setAdvOpen((open) => !open)}
        >
          <span>筛选</span>
          {advCount > 0 && <span className="board-filter-count" aria-label={`${advCount} 个生效条件`}>{advCount}</span>}
          <ChevronDown size={12} aria-hidden="true" className={advOpen ? '' : 'is-flipped'} />
        </button>
        <button
          type="button"
          className={`board-toggle-chip${rootOnly ? ' is-on' : ''}`}
          aria-pressed={rootOnly}
          data-filter-root-only="true"
          title="隐藏委派子单，只看顶层主 Issue"
          onClick={toggleRootOnly}
        >
          <span className="board-toggle-dot" aria-hidden="true" />
          <span>仅看主单</span>
        </button>
        <button
          type="button"
          className={`board-toggle-chip board-related-toggle${highlightRelated ? ' is-on' : ''}`}
          aria-pressed={highlightRelated}
          title="鼠标悬停任一卡片时高亮同源 Issue 家族"
          onClick={() => setHighlightRelated((value) => !value)}
        >
          <span className="board-toggle-dot" aria-hidden="true" />
          <span>同源高亮</span>
        </button>
        <button
          type="button"
          className="board-toggle-chip board-color-cycle"
          data-color-cycle="true"
          title={`切换卡片配色：${CARD_COLOR_LABELS[cardColor]} → ${CARD_COLOR_LABELS[nextCardColorMode(cardColor)]}（偏好自动记忆）`}
          onClick={() => setCardColor(nextCardColorMode)}
        >
          <span className="board-toggle-dot" aria-hidden="true" />
          <span>{CARD_COLOR_LABELS[cardColor]}</span>
        </button>
        {(filtering || timeScope !== 'today') && (
          <button type="button" className="board-filter-reset" aria-label="重置看板筛选" onClick={clearFilters}>
            <X size={13} /> 重置
          </button>
        )}
      </div>
    </div>
  )
}
