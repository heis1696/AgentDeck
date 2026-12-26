/**
 * CapabilityMatrix：Capability Hub v2 主画布核心——6 后端能力装配矩阵 + 会话级 Agent 按需挂载 Popover。
 * 严格单向依赖 shared/capability-model 与 hooks/useInteractionLayer，无跨域导入环。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Layers, Minus, Plus, RefreshCw, ScanSearch, Server, Sparkles } from 'lucide-react'
import type { AgentInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { EmptyState } from '../../ui/EmptyState'
import {
  MATRIX_BACKENDS,
  type CapabilityRow,
  type MatrixBackendDef,
  type MatrixBackendId,
  type MatrixCellInfo
} from './shared/capability-model'
import { CellStateIcon } from './shared/ui'

const SESSION_MCP_BACKENDS = new Set(['claude', 'codex', 'agy', 'pi', 'workbuddy'])

interface AttachPopoverState {
  mcpName: string
  left: number
  top: number
}

export interface CapabilityMatrixProps {
  allRows: readonly CapabilityRow[]
  visibleRows: readonly CapabilityRow[]
  totalSkillCount: number
  totalMcpCount: number
  assignableAgents: readonly AgentInfo[]
  busy: boolean
  skillWritesBlocked: boolean
  mcpWritesBlocked: boolean
  globalWritesBlocked: boolean
  onToggleCell: (row: CapabilityRow, backend: MatrixBackendDef, cell: MatrixCellInfo) => void
  onBatchSyncBackend: (backend: MatrixBackendDef) => void
  onInspect: (row: CapabilityRow) => void
  onToggleAgentAttach: (mcpName: string, agentId: string) => Promise<void> | void
  onOpenDiscover: () => void
  onOpenScan: () => void
  onCreateSkill: () => void
  onCreateMcp: () => void
}

export function CapabilityMatrix({
  allRows,
  visibleRows,
  totalSkillCount,
  totalMcpCount,
  assignableAgents,
  busy,
  skillWritesBlocked,
  mcpWritesBlocked,
  globalWritesBlocked,
  onToggleCell,
  onBatchSyncBackend,
  onInspect,
  onToggleAgentAttach,
  onOpenDiscover,
  onOpenScan,
  onCreateSkill,
  onCreateMcp
}: CapabilityMatrixProps) {
  const [hoveredCol, setHoveredCol] = useState<MatrixBackendId | null>(null)
  const [collapsed, setCollapsed] = useState<{ skill: boolean; mcp: boolean }>({ skill: false, mcp: false })
  const [attachPopover, setAttachPopover] = useState<AttachPopoverState | null>(null)
  const [attachingAgentId, setAttachingAgentId] = useState<string | null>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  useInteractionLayer<HTMLDivElement>({
    open: attachPopover !== null,
    onClose: () => setAttachPopover(null),
    kind: 'popover',
    name: 'agent-attach-popover',
    closeOnOutside: true,
    layerRef: popoverRef
  })

  // 如果目标 MCP 行已被删除，自动收起弹出层
  useEffect(() => {
    if (!attachPopover) return
    if (!allRows.some((row) => row.kind === 'mcp' && row.name === attachPopover.mcpName)) {
      setAttachPopover(null)
    }
  }, [allRows, attachPopover])

  const backendStats = useMemo(() => {
    const out = {} as Record<MatrixBackendId, { activeCount: number; outdatedCount: number }>
    for (const backend of MATRIX_BACKENDS) {
      let activeCount = 0
      let outdatedCount = 0
      for (const row of allRows) {
        const st = row.cells[backend.id].visualState
        if (st === 'synced' || st === 'shared' || st === 'outdated') activeCount++
        if (st === 'outdated') outdatedCount++
      }
      out[backend.id] = { activeCount, outdatedCount }
    }
    return out
  }, [allRows])

  const skillRows = useMemo(() => visibleRows.filter((row) => row.kind === 'skill'), [visibleRows])
  const mcpRows = useMemo(() => visibleRows.filter((row) => row.kind === 'mcp'), [visibleRows])
  const sections = useMemo(
    () => [
      { kind: 'skill' as const, label: '技能 Skills', items: skillRows },
      { kind: 'mcp' as const, label: '工具 MCP', items: mcpRows }
    ].filter((sec) => sec.items.length > 0),
    [skillRows, mcpRows]
  )

  const openAttachPopover = (mcpName: string, anchor: HTMLButtonElement) => {
    if (mcpWritesBlocked) return
    if (attachPopover?.mcpName === mcpName) {
      setAttachPopover(null)
      return
    }
    const rect = anchor.getBoundingClientRect()
    const popW = 264
    const popH = Math.min(340, 88 + assignableAgents.length * 42)
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const left = Math.min(Math.max(12, vw - popW - 14), Math.max(12, rect.right - popW))
    const top = Math.min(Math.max(12, vh - popH - 14), Math.max(12, rect.bottom + 6))
    setAttachPopover({ mcpName, left, top })
  }

  const handleToggleAgent = async (mcpName: string, agentId: string) => {
    if (attachingAgentId || mcpWritesBlocked) return
    setAttachingAgentId(agentId)
    try {
      await onToggleAgentAttach(mcpName, agentId)
    } finally {
      setAttachingAgentId(null)
    }
  }

  // 共享目录完全为空（非筛选导致）
  if (totalSkillCount === 0 && totalMcpCount === 0) {
    return (
      <div className="ch-matrix-empty-card">
        <EmptyState
          icon={Layers}
          title="还没有能力资产"
          description="技能（SKILL.md）与 MCP 服务器将统一汇入此多后端装配矩阵，一键分发到 CC / ZC / CX / AGY / OC / DSH / PI / WB 或按需装配给 Agent。"
          action={
            <>
              <button type="button" className="btn primary" disabled={skillWritesBlocked} onClick={onCreateSkill}>
                <Plus size={14} /> 新建技能
              </button>
              <button type="button" className="btn" disabled={mcpWritesBlocked} onClick={onCreateMcp}>
                <Server size={14} /> 新建 MCP
              </button>
              <button type="button" className="btn" onClick={onOpenDiscover}>
                <Sparkles size={14} /> 在线发现
              </button>
              <button type="button" className="btn" onClick={onOpenScan}>
                <ScanSearch size={14} /> 扫描本机 CLI
              </button>
            </>
          }
        />
      </div>
    )
  }

  const activeAttachRow = attachPopover
    ? allRows.find((row) => row.kind === 'mcp' && row.name === attachPopover.mcpName)
    : undefined

  return (
    <>
      <div className="ch-matrix-wrap">
        <table className="ch-matrix-table" aria-label="多后端能力装配矩阵">
          <colgroup>
            <col className="ch-col-cap" />
            {MATRIX_BACKENDS.map((b) => <col key={b.id} className="ch-col-backend" />)}
            <col className="ch-col-agent" />
          </colgroup>
          <thead>
            <tr className="ch-matrix-group-row">
              <th aria-hidden="true" />
              <th colSpan={MATRIX_BACKENDS.length} className="col-div">全局分发（CLI 用户级配置同步）</th>
              <th className="col-div">按需装配（会话注入）</th>
            </tr>
            <tr className="ch-matrix-head-row">
              <th>能力资产</th>
              {MATRIX_BACKENDS.map((backend, idx) => {
                const stats = backendStats[backend.id]
                const isHl = hoveredCol === backend.id
                const title = stats.outdatedCount > 0
                  ? `${backend.label} · 点击批量重同步 ${stats.outdatedCount} 项差异资产`
                  : `${backend.label} · 已装 ${stats.activeCount} 项`
                return (
                  <th
                    key={backend.id}
                    className={`${idx === 0 ? 'col-div' : ''} ${isHl ? 'col-hl' : ''}`}
                    onMouseEnter={() => setHoveredCol(backend.id)}
                    onMouseLeave={() => setHoveredCol((cur) => (cur === backend.id ? null : cur))}
                  >
                    <button
                      type="button"
                      className="ch-th-backend"
                      data-batch-backend={backend.id}
                      disabled={busy || globalWritesBlocked}
                      title={title}
                      onClick={() => onBatchSyncBackend(backend)}
                    >
                      <b>{backend.short}</b>
                      <span>
                        {stats.activeCount}
                        {stats.outdatedCount > 0 && (
                          <em className="ch-th-outdated" aria-label={`${stats.outdatedCount} 项有差异`}>
                            · {stats.outdatedCount}
                            <RefreshCw size={10} aria-hidden="true" />
                          </em>
                        )}
                      </span>
                    </button>
                  </th>
                )
              })}
              <th className="col-div">绑定 Agent</th>
            </tr>
          </thead>
          <tbody>
            {sections.length === 0 ? (
              <tr>
                <td colSpan={MATRIX_BACKENDS.length + 2} className="ch-matrix-no-match">
                  <span>当前筛选无匹配能力 — 可调整筛选条件，或点上方</span>
                  <button type="button" className="btn ch-btn-xs" onClick={onOpenDiscover}>
                    <Sparkles size={12} /> 在线发现
                  </button>
                  <span>从 skills.sh 安装</span>
                </td>
              </tr>
            ) : (
              sections.map((section) => {
                const isClosed = collapsed[section.kind]
                return (
                  <SectionGroup
                    key={section.kind}
                    kind={section.kind}
                    label={section.label}
                    items={section.items}
                    isClosed={isClosed}
                    hoveredCol={hoveredCol}
                    busy={busy}
                    skillWritesBlocked={skillWritesBlocked}
                    mcpWritesBlocked={mcpWritesBlocked}
                    onToggleSection={() => setCollapsed((prev) => ({ ...prev, [section.kind]: !prev[section.kind] }))}
                    onHoverCol={setHoveredCol}
                    onInspect={onInspect}
                    onToggleCell={onToggleCell}
                    onOpenAttachPopover={openAttachPopover}
                  />
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {attachPopover && activeAttachRow && (
        <div
          ref={popoverRef}
          className="ch-popover"
          data-attach-popover={attachPopover.mcpName}
          role="dialog"
          aria-label={`按需挂载 ${attachPopover.mcpName}`}
          style={{ left: `${attachPopover.left}px`, top: `${attachPopover.top}px` }}
        >
          <div className="ch-pop-head">
            <span className="ch-pop-title">按需挂载「{attachPopover.mcpName}」</span>
            <button type="button" className="btn ghost ch-btn-xs" onClick={() => setAttachPopover(null)}>完成</button>
          </div>
          <p className="ch-pop-sub">仅随勾选 Agent 的会话临时注入，不写入全局 CLI 配置</p>
          {assignableAgents.length === 0 ? (
            <div className="ch-pop-empty">暂无可绑定的自定义 Agent，请先在 Agent 页创建。</div>
          ) : (
            <div className="ch-pop-list">
              {assignableAgents.map((agent) => {
                const attached = Boolean(agent.attachedMcpServers?.includes(attachPopover.mcpName))
                const supportsSession = SESSION_MCP_BACKENDS.has(agent.backend)
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="checkbox"
                    aria-checked={attached}
                    disabled={attachingAgentId !== null || mcpWritesBlocked}
                    className={`ch-pop-opt ${attached ? 'active' : ''}`}
                    onClick={() => void handleToggleAgent(attachPopover.mcpName, agent.id)}
                  >
                    <span className={`ch-pop-check ${attached ? 'checked' : ''}`} aria-hidden="true">
                      {attached && <Check size={11} />}
                    </span>
                    <span className="ch-a-dot" style={{ backgroundColor: agent.color || 'var(--accent)' }} aria-hidden="true" />
                    <span className="ch-pop-agent-name">{agent.name}</span>
                    <span className="ch-pop-backend" title={supportsSession ? '支持会话级零污染注入' : '该后端不支持原生会话级注入，建议同步到全局配置'}>
                      {agent.backend}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </>
  )
}

function SectionGroup({
  kind,
  label,
  items,
  isClosed,
  hoveredCol,
  busy,
  skillWritesBlocked,
  mcpWritesBlocked,
  onToggleSection,
  onHoverCol,
  onInspect,
  onToggleCell,
  onOpenAttachPopover
}: {
  kind: 'skill' | 'mcp'
  label: string
  items: readonly CapabilityRow[]
  isClosed: boolean
  hoveredCol: MatrixBackendId | null
  busy: boolean
  skillWritesBlocked: boolean
  mcpWritesBlocked: boolean
  onToggleSection: () => void
  onHoverCol: (id: MatrixBackendId | null) => void
  onInspect: (row: CapabilityRow) => void
  onToggleCell: (row: CapabilityRow, backend: MatrixBackendDef, cell: MatrixCellInfo) => void
  onOpenAttachPopover: (mcpName: string, anchor: HTMLButtonElement) => void
}) {
  const rowWritesBlocked = kind === 'skill' ? skillWritesBlocked : mcpWritesBlocked

  return (
    <>
      <tr className="ch-matrix-section-row">
        <td colSpan={MATRIX_BACKENDS.length + 2}>
          <button
            type="button"
            className="ch-section-toggle"
            data-toggle-group={kind}
            aria-expanded={!isClosed}
            onClick={onToggleSection}
          >
            {isClosed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            <span>{label}</span>
            <span className="ch-section-count">{items.length}</span>
          </button>
        </td>
      </tr>
      {!isClosed && items.map((row) => (
        <tr key={row.key} className="ch-matrix-row">
          <td className="ch-cap-cell">
            <button
              type="button"
              className="ch-cap-btn"
              data-inspect-cap={row.key}
              title="点击在右侧抽屉查看 / 编辑源码与配置"
              onClick={() => onInspect(row)}
            >
              <span className={`ch-cap-icon is-${row.kind}`} aria-hidden="true">
                {row.kind === 'skill' ? <Sparkles size={14} /> : <Server size={14} />}
              </span>
              <span className="ch-cap-text">
                <strong>{row.name}</strong>
                <small>{row.subtitle}</small>
              </span>
            </button>
          </td>
          {MATRIX_BACKENDS.map((backend, idx) => {
            const cell = row.cells[backend.id]
            const isNone = cell.visualState === 'none'
            // 'session' 提示前往最右列：不直接写配置，即使全局写入阻断或非写操作也允许点击提示
            const cellDisabled = isNone || (cell.visualState !== 'session' && (busy || rowWritesBlocked))
            return (
              <td
                key={backend.id}
                className={`${idx === 0 ? 'col-div' : ''} ${hoveredCol === backend.id ? 'col-hl' : ''}`}
                onMouseEnter={() => onHoverCol(backend.id)}
                onMouseLeave={() => onHoverCol(null)}
              >
                <button
                  type="button"
                  className={`ch-cell-btn st-${cell.visualState}`}
                  disabled={cellDisabled}
                  data-toggle-cell={`${row.key}|${backend.id}`}
                  data-cell-state={cell.visualState}
                  title={`${backend.label}：${cell.tooltip}`}
                  aria-label={`${row.name} 在 ${backend.label}：${cell.tooltip}`}
                  onClick={() => onToggleCell(row, backend, cell)}
                >
                  <CellStateIcon state={cell.visualState} />
                </button>
              </td>
            )
          })}
          <td className="col-div">
            {row.kind === 'skill' ? (
              <span className="ch-na-dash" aria-label="Skill 走全局分发同步">
                <Minus size={14} aria-hidden="true" />
              </span>
            ) : (
              <button
                type="button"
                className={`ch-agent-attach-btn ${row.attachedAgents.length > 0 ? 'has' : ''}`}
                disabled={busy || mcpWritesBlocked}
                data-attach-cap={row.name}
                title="勾选按会话注入给哪些 Agent（不污染全局 CLI 配置）"
                onClick={(e) => onOpenAttachPopover(row.name, e.currentTarget)}
              >
                {row.attachedAgents.length > 0 ? (
                  <>
                    <span className="ch-a-dots" aria-hidden="true">
                      {row.attachedAgents.slice(0, 2).map((agent) => (
                        <span
                          key={agent.id}
                          className="ch-a-dot"
                          style={{ backgroundColor: agent.color || 'var(--accent)' }}
                        />
                      ))}
                    </span>
                    <span className="ch-a-names">
                      {row.attachedAgents[0].name}
                      {row.attachedAgents.length > 1 ? ` +${row.attachedAgents.length - 1}` : ''}
                    </span>
                  </>
                ) : (
                  <>
                    <Plus size={12} aria-hidden="true" />
                    <span>挂载</span>
                  </>
                )}
              </button>
            )}
          </td>
        </tr>
      ))}
    </>
  )
}
