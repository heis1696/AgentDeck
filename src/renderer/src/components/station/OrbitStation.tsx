import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { useRuntimeChildren, useRuntimeTask } from '../../hooks/useRuntimeStatus'
import {
  buildStationTree,
  countStationStates,
  crewDisplayName,
  deriveCrewState,
  flattenStationTree,
  type StationNode
} from './stationModel'

import { DeskIcon } from './stationSprites'
import './orbit-station.css'

export interface OrbitStationProps {
  tasks: Task[]
  agentNames: Record<string, string>
  onOpen: (id: string) => void
}

/** 工位（含递归子单支线）：整格即按钮，头像点击跳任务；内部 useRuntimeTask 实时刷新姿态与标签 */
const StationCell = memo(function StationCell({
  node,
  agentNames,
  onOpen
}: {
  node: StationNode
  agentNames: Record<string, string>
  onOpen: (id: string) => void
}) {
  const task = useRuntimeTask(node.task)
  const state = deriveCrewState(task)
  const name = crewDisplayName(node, agentNames)
  const role = node.depth === 0 ? '领队' : `队员 ${node.index}`
  const title = `${task.title} · ${state.label}${state.sub ? ` · ${state.sub}` : ''}`
  return (
    <li className={`stx-cell${state.id === 'executing' ? ' is-flow' : ''}${node.depth === 0 ? ' is-root-cell' : ''}`}>
      <button
        type="button"
        className={`stx-bay is-${state.id}${node.depth === 0 ? ' is-root' : ''}`}
        aria-label={`打开任务：${task.title}（${state.label}）`}
        title={title}
        onClick={() => onOpen(task.id)}
      >
        <span className="stx-role" aria-hidden="true">{role}</span>
        <span className="stx-name">{name}</span>
        <span className="stx-chip">{state.label}</span>
        <span className="stx-sub">{state.sub}</span>
        <DeskIcon active={state.id === 'executing'} />
      </button>
      {/* 根单的直属子单由顶层母线行渲染；深层子单在父工位下挂支线，避免根行重复 */}
      {node.depth > 0 && node.children.length > 0 && (
        <div className="stx-branch">
          <ul className="stx-row">
            {node.children.map((child) => (
              <StationCell key={child.task.id} node={child} agentNames={agentNames} onOpen={onOpen} />
            ))}
          </ul>
        </div>
      )}
    </li>
  )
})

/** 主场景和无 WebGL 的层级列表共用实时任务树。 */
export const OrbitStation = memo(function OrbitStation({ tasks, agentNames, onOpen }: OrbitStationProps) {
  // 页脚与计数跟随实时阶段变化（与工位级 useRuntimeTask 同源的订阅层）
  const liveTasks = useRuntimeChildren(tasks)
  const root = useMemo(() => buildStationTree(liveTasks), [liveTasks])
  const nodes = useMemo(() => flattenStationTree(root), [root])
  const counts = useMemo(() => countStationStates(nodes), [nodes])

  const [paused, setPaused] = useState(false)
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    const onVisibility = () => setHidden(Boolean(document.hidden))
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])
  const togglePause = useCallback(() => setPaused((value) => !value), [])

  // 页脚排序：attention 态（等待/审核/失败）靠前，其余按树序
  const members = useMemo(() => new Map(nodes.map(node => [node.task.id, crewDisplayName(node, agentNames)])), [nodes, agentNames])
  const footOrder = useMemo(() => {
    const attention = nodes.filter((node) => node.state.attention)
    const rest = nodes.filter((node) => !node.state.attention)
    return [...attention, ...rest]
  }, [nodes])

  if (!root) return null

  const segments: Array<{ id: string; label: string; num: number }> = []
  if (counts.running > 0) segments.push({ id: 'running', label: '运行', num: counts.running })
  if (counts.queued > 0) segments.push({ id: 'queued', label: '排队', num: counts.queued })
  if (counts.waiting > 0) segments.push({ id: 'waiting', label: '等待', num: counts.waiting })
  if (counts.reviewing > 0) segments.push({ id: 'reviewing', label: '待审', num: counts.reviewing })
  if (counts.failed > 0) segments.push({ id: 'failed', label: '失败', num: counts.failed })
  if (counts.delivered > 0) segments.push({ id: 'delivered', label: '已交付', num: counts.delivered })

  return (
    <section
      className={`stx${paused ? ' is-paused' : ''}${hidden ? ' is-hidden' : ''}`}
      aria-label={`办公室 · ${root.task.title}`}
      data-paused={paused || undefined}
      data-hidden={hidden || undefined}
    >
      <header className="stx-head">
        <div className="stx-title-wrap">
          <h3 className="stx-title">办公室 · {root.task.title}</h3>
          <p className="stx-counts">
            {segments.length > 0 ? segments.map((segment) => (
              <span key={segment.id} className="stx-count">
                {segment.label}&nbsp;<span className="stx-count-num">{segment.num}</span>
              </span>
            )) : (
              <span className="stx-count">成员&nbsp;<span className="stx-count-num">{counts.total}</span></span>
            )}
          </p>
        </div>
        <button
          type="button"
          className={`stx-pause${paused ? ' is-on' : ''}`}
          aria-pressed={paused}
          onClick={togglePause}
        >
          {paused ? '▶ 播放动画' : '⏸ 暂停动画'}
        </button>
      </header>

      <div className="stx-scene">
          <ul className="stx-root-row">
            <StationCell node={root} agentNames={agentNames} onOpen={onOpen} />
          </ul>
          {root.children.length > 0 && (
            <ul className="stx-row">
              {root.children.map((child) => (
                <StationCell key={child.task.id} node={child} agentNames={agentNames} onOpen={onOpen} />
              ))}
            </ul>
          )}
      </div>

      <footer className="stx-foot">
        {footOrder.map((node) => (
          <button
            key={node.task.id}
            type="button"
            className={`stx-foot-row is-${node.state.id}`}
            aria-label={`打开任务：${node.task.title}`}
            title={`${node.task.title} · ${node.state.label}${node.state.sub ? ` · ${node.state.sub}` : ''}`}
            onClick={() => onOpen(node.task.id)}
          >
            <i className="stx-foot-dot" aria-hidden="true" />
            <span className="stx-foot-name">
              {node.depth === 0 ? '领队 · ' : (members.get(node.task.parentTaskId ?? '') || '团队') + ' → '}
              {crewDisplayName(node, agentNames)}
            </span>
            <span className="stx-foot-state">{node.state.label}</span>
            <span className="stx-foot-sub">{node.state.sub || node.task.title}</span>
            <span className="stx-foot-go" aria-hidden="true">›</span>
          </button>
        ))}
      </footer>
    </section>
  )
})
