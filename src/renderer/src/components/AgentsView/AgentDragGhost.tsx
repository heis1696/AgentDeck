// 拖拽改组或排序期间跟随指针的悬浮预览卡片组件。

import type { PointerDragState } from './useAgentPointerDrag'

export interface AgentDragGhostProps {
  pointerDrag: PointerDragState | null
  targetLabel: string | null
}

export function AgentDragGhost({ pointerDrag, targetLabel }: AgentDragGhostProps) {
  if (!pointerDrag) return null
  return (
    <>
      {/* 拖拽改组跟随指针的悬浮预览卡（pointer-events: none 不阻挡滚轮与落点探测） */}
      <div
        className="tm-drag-ghost"
        role="status"
        aria-live="polite"
        style={{ left: pointerDrag.x + 14, top: pointerDrag.y + 14 }}
      >
        <span className="agent-avatar sm" style={{ background: pointerDrag.agent.color }}>
          {pointerDrag.agent.name.slice(0, 1)}
        </span>
        <span className="tm-drag-ghost-text">
          <strong>{pointerDrag.agent.name}</strong>
          <span>
            {targetLabel
              ? `松手移至「${targetLabel}」`
              : '拖到目标分组松手 · 可滚轮滚动'}
          </span>
        </span>
      </div>
    </>
  )
}
