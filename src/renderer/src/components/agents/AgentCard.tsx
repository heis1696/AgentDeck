import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowDown, ArrowRight, ArrowUp, Copy, Star,
  Download,
  Eye,
  History,
  Lock,
  MessageCircle,
  Pencil,
  Power,
  Sparkles,
  Unlock,
  X,
  Zap
} from 'lucide-react'
import type { AgentGroup, AgentInfo, ApiPresetInfo, WorkerReviewSummary } from '../../api'
import { isComposingKey } from '../../ui/interaction-center'
import { isForgeAgent } from '../../../../shared/forge'
import { isGitAgent } from '../../../../shared/git-ui'
import { isPredictionAgent } from '../../../../shared/composer-prediction'
import { isSystemAgent, isTriageAgent } from '../../../../shared/triage'
import { resolveSubordinateIds } from '../../../../shared/team-evolution'
import { AgentGroupMoveMenu } from './AgentGroupMoveMenu'
import { THINKING_LABELS, type StudioRailTab } from './constants'

export interface AgentCardProps {
  agent: AgentInfo
  favorite?: boolean
  onToggleFavorite?: () => void
  onDuplicate?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  sortManual?: boolean
  dropPosition?: 'before' | 'after'
  allAgents: AgentInfo[]
  preset?: ApiPresetInfo
  review?: WorkerReviewSummary
  group?: AgentGroup
  groups?: AgentGroup[]
  showGroupBadge?: boolean
  draggableEnabled?: boolean
  isDragging?: boolean
  canWrite: boolean
  deleting: boolean
  onOpenStudio: (agent: AgentInfo, initialRailTab?: StudioRailTab) => void
  onToggleLock: (agent: AgentInfo) => void
  onToggleEnabled: (agent: AgentInfo, disabled: boolean) => void
  /** 卡片快捷切换队长标记 / 只读共享工作区，与设计工作台底部开关等效 */
  onToggleFlag?: (agent: AgentInfo, key: 'isLeader' | 'sharedWorkspace') => void
  onRestorePrototype: (leaderId: string, protoId: string) => void
  onExportMd: (agent: AgentInfo) => void
  onDelete: (id: string) => void
  onMoveToGroup?: (agentId: string, targetGroupId: string | undefined) => void
  onOpenGroupManager?: () => void
  onPointerDragStart?: (agent: AgentInfo, clientX: number, clientY: number) => void
  shouldSuppressClick?: () => boolean
}

const MAX_REL_PILLS = 4

function systemSummary(agent: AgentInfo): { subtitle: string; badgeClass: string; footHint: string } {
  if (isPredictionAgent(agent)) {
    return {
      subtitle: agent.note || '用于「独立预测 Agent」，每次生成一条可编辑建议。',
      badgeClass: 'is-proto',
      footHint: '对话预测 · API 预设直连'
    }
  }
  if (isForgeAgent(agent)) {
    return {
      subtitle: agent.note || '从描述生成 Agent、改进提示词与路由评测引擎',
      badgeClass: 'is-derived',
      footHint: 'agent-crafter 技能驱动'
    }
  }
  if (isTriageAgent(agent)) {
    return {
      subtitle: agent.note || '动态思考强度（auto）的任务难度定档评估引擎',
      badgeClass: 'is-specialist',
      footHint: 'thinking-triage 技能驱动'
    }
  }
  if (isGitAgent(agent)) {
    return {
      subtitle: agent.note || '内置 Git 工作台提交信息起草与变更摘要引擎',
      badgeClass: 'is-proto',
      footHint: 'Git 工作台直连推理'
    }
  }
  return {
    subtitle: agent.note || '平台内置辅助引擎',
    badgeClass: 'is-proto',
    footHint: '系统内置引擎'
  }
}

export function AgentCard({
  agent,
  favorite, onToggleFavorite, onDuplicate, onMoveUp, onMoveDown, sortManual, dropPosition,
  allAgents,
  preset,
  review,
  group,
  groups,
  showGroupBadge = false,
  draggableEnabled = false,
  isDragging = false,
  canWrite,
  deleting,
  onOpenStudio,
  onToggleLock,
  onToggleEnabled,
  onToggleFlag,
  onRestorePrototype,
  onExportMd,
  onDelete,
  onMoveToGroup,
  onOpenGroupManager,
  onPointerDragStart,
  shouldSuppressClick
}: AgentCardProps) {
  const isSys = isSystemAgent(agent)
  // 领队判据与可驱使同口径：显式 isLeader，或按有效名单（显式 ∪ 公共，去重）——只靠公共成员获得派单能力的队长也带领队徽标
  const isLead = !isSys && (agent.isLeader === true || resolveSubordinateIds(agent, allAgents).length > 0)
  const proto = agent.derivedFrom ? allAgents.find((x) => x.id === agent.derivedFrom) : undefined
  const thinkLabel = agent.thinking ? (THINKING_LABELS[agent.thinking] ?? agent.thinking) : '默认'

  const byId = (id: string) => allAgents.find((x) => x.id === id)
  // 可驱使按有效名单（显式 ∪ 公共，去重）展示；公共成员药丸带浅青底与「公共」小标，区别于显式勾选
  const subAgents = resolveSubordinateIds(agent, allAgents).map(byId).filter((x): x is AgentInfo => Boolean(x))
  const conAgents = (agent.consultants ?? []).map(byId).filter((x): x is AgentInfo => Boolean(x))

  const handleOpen = () => {
    if (shouldSuppressClick?.()) return
    if (canWrite) onOpenStudio(agent, 'forge')
  }

  if (isSys) {
    const sys = systemSummary(agent)
    return (
      <div
        className="tm-card is-system"
        role="button"
        aria-disabled={!canWrite}
        tabIndex={canWrite ? 0 : -1}
        onClick={handleOpen}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || isComposingKey(e.nativeEvent) || !canWrite) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleOpen()
          }
        }}
      >
        <div className="tm-card-top">
          <div className="agent-avatar" style={{ background: agent.color }}>
            {agent.name.slice(0, 1)}
          </div>
          <div className="tm-id">
            <div className="tm-name-row">
              <span className="tm-name" title={agent.name}>{agent.name}</span>
              <span className={`tm-role-tag ${sys.badgeClass}`}><Sparkles size={11} aria-hidden="true" />系统内置</span>
            </div>
            <span className="tm-role" title={sys.subtitle}>{sys.subtitle}</span>
          </div>
          <div className="tm-acts" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="btn sm"
              disabled={!canWrite}
              onClick={handleOpen}
            >
              配置引擎
            </button>
          </div>
        </div>

        <div className="tm-engine-strip">
          <span className="tm-eng-chip">平台 <strong>{agent.backend}</strong></span>
          <span className="tm-eng-sep">·</span>
          <span className="tm-eng-chip tm-mono">{agent.model || (isPredictionAgent(agent) ? '模型未配置' : '平台默认')}</span>
          <span className="tm-eng-sep">·</span>
          <span className="tm-eng-chip">思考 <strong>{thinkLabel}</strong></span>
          {preset && (
            <>
              <span className="tm-eng-sep">·</span>
              <span className="tm-eng-chip" title={`连接：${preset.name} · ${preset.baseURL}`}>
                预设 <strong>{preset.name}</strong>
              </span>
            </>
          )}
        </div>

        <div className="tm-card-foot">
          <span>{sys.footHint}</span>
          <span className="tm-enter-link">配置引擎<ArrowRight size={11} aria-hidden="true" /></span>
        </div>
      </div>
    )
  }

  const roleTag = isLead
    ? { cls: 'is-lead', text: '领队', ...(agent.isLeader ? { title: '已显式标记为队长（自动纳入所有公共队员）' } : {}) }
    : agent.derivedFrom
      ? {
          cls: 'is-derived',
          text: agent.workspaceKeys?.length ? '工作区专职' : '全局专职',
          title: proto ? `源自 ${proto.name}` : undefined
        }
      : agent.sharedWorkspace
        ? { cls: 'is-specialist', text: '只读专员' }
        : { cls: 'is-proto', text: '通用原型' }

  const passPct = review && review.total > 0 ? Math.round((review.passRate ?? 0) * 100) : null
  const canDrag = draggableEnabled && canWrite && Boolean(onPointerDragStart)

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canDrag || e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, select, textarea, .tm-acts, .tm-muted-protos, .tm-health-btn, .tm-move-wrap')) {
      return
    }
    onPointerDragStart?.(agent, e.clientX, e.clientY)
  }

  return (
    <div
      data-agent-sort-id={agent.id}
      className={`tm-card ${dropPosition ? `is-sort-${dropPosition}` : ''} ${isLead ? 'is-leader' : ''} ${canDrag ? 'is-draggable' : ''} ${isDragging ? 'is-dragging' : ''}`}
      role="button"
      aria-disabled={!canWrite}
      tabIndex={canWrite ? 0 : -1}
      onPointerDown={canDrag ? handlePointerDown : undefined}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || isComposingKey(e.nativeEvent) || !canWrite) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          handleOpen()
        }
      }}
    >
      <div className="tm-card-top">
        <div className="agent-avatar" style={{ background: agent.color }}>
          {agent.name.slice(0, 1)}
        </div>
        <div className="tm-id">
          <div className="tm-name-row">
            <span className="tm-name" title={agent.name}>{agent.name}</span>
            <span className={`tm-role-tag ${roleTag.cls}`} title={roleTag.title}>
              {isLead && <Zap size={11} aria-hidden="true" />}
              {roleTag.text}
            </span>
            {agent.isPublic && (
              <span className="tm-public-tag" title="公共队员：自动进入每位队长的队员清单">公共</span>
            )}
            {showGroupBadge && group && (
              <span className="tm-group-badge" title={`分组：${group.name}`}>
                <span className="tm-group-dot" style={{ background: group.color }} aria-hidden="true" />
                {group.name}
              </span>
            )}
            {agent.disabled && (
              <span className="tm-lock-flag" title="已停用：领队看不到、派不到该成员">
                <Power size={11} />
              </span>
            )}
            {agent.locked && (
              <span className="tm-lock-flag" title="已锁定（领队不可自动调优或退役）">
                <Lock size={11} />
              </span>
            )}
          </div>
          <span className="tm-role" title={agent.role || agent.note || ''}>
            {agent.role || agent.note || '未设定位'}
          </span>
        </div>
        <div className="tm-acts" onClick={(e) => e.stopPropagation()}>
          <button type="button" className={`tm-act ${favorite ? 'is-favorite' : ''}`} aria-label={favorite ? '取消爱用' : '设为爱用'} aria-pressed={Boolean(favorite)} title={favorite ? '取消爱用' : '设为爱用'} onClick={onToggleFavorite}><Star size={14} fill={favorite ? 'currentColor' : 'none'} /></button>
          <button type="button" className="tm-act" aria-label="创建副本" title="创建副本" disabled={!canWrite} onClick={onDuplicate}><Copy size={14} /></button>
        </div>
      </div>

      <div className="tm-acts tm-card-tools" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="tm-act" aria-label="上移" title="上移" disabled={!sortManual || !onMoveUp} onClick={onMoveUp}><ArrowUp size={14} /></button>
        <button type="button" className="tm-act" aria-label="下移" title="下移" disabled={!sortManual || !onMoveDown} onClick={onMoveDown}><ArrowDown size={14} /></button>
        {groups && groups.length > 0 && onMoveToGroup && onOpenGroupManager && (
          <AgentGroupMoveMenu
            agentName={agent.name}
            currentGroupId={group?.id}
            groups={groups}
            disabled={!canWrite}
            onMoveToGroup={(targetGroupId) => onMoveToGroup(agent.id, targetGroupId)}
            onOpenManager={onOpenGroupManager}
          />
        )}
        {!isSystemAgent(agent) && (
          <button
            type="button"
            className="tm-act"
            aria-pressed={Boolean(agent.disabled)}
            aria-label={agent.disabled ? `启用「${agent.name}」` : `停用「${agent.name}」`}
            title={agent.disabled ? '已停用（点此启用）：领队目前看不到它' : '点击停用：保留编制，但领队看不到、派不到它'}
            disabled={!canWrite}
            onClick={() => onToggleEnabled(agent, !agent.disabled)}
          >
            <Power size={13} />
          </button>
        )}
        {onToggleFlag && (
          <>
            <button
              type="button"
              className={`tm-act ${agent.isLeader ? 'is-on' : ''}`}
              aria-pressed={Boolean(agent.isLeader)}
              aria-label={agent.isLeader ? `取消「${agent.name}」的队长标记` : `将「${agent.name}」标记为队长`}
              title={agent.isLeader ? '已标记为队长（点击取消，恢复默认规则）' : '点击标记为队长（自动纳入所有公共队员）'}
              disabled={!canWrite}
              onClick={() => onToggleFlag(agent, 'isLeader')}
            >
              <Zap size={13} />
            </button>
            <button
              type="button"
              className={`tm-act ${agent.sharedWorkspace ? 'is-on' : ''}`}
              aria-pressed={Boolean(agent.sharedWorkspace)}
              aria-label={agent.sharedWorkspace ? `将「${agent.name}」切回隔离 worktree` : `将「${agent.name}」设为只读共享工作区`}
              title={agent.sharedWorkspace ? '只读共享工作区（点击切回隔离 worktree）' : '隔离 worktree 执行（点击设为只读共享工作区）'}
              disabled={!canWrite}
              onClick={() => onToggleFlag(agent, 'sharedWorkspace')}
            >
              <Eye size={13} />
            </button>
          </>
        )}
        {agent.derivedFrom && (
          <button
            type="button"
            className={agent.locked ? 'tm-act is-locked' : 'tm-act'}
            title={agent.locked ? '已锁定（点此解锁允许领队调优）' : '点击锁定（防止领队自动修改或退役）'}
            disabled={!canWrite}
            onClick={() => onToggleLock(agent)}
          >
            {agent.locked ? <Lock size={13} /> : <Unlock size={13} />}
          </button>
        )}
        <button
          type="button"
          className="tm-act"
          title="进入设计工作台编辑"
          disabled={!canWrite}
          onClick={() => onOpenStudio(agent, 'forge')}
        >
          <Pencil size={13} />
        </button>
        <button
          type="button"
          className="tm-act"
          title="用锻造师打磨提示词"
          disabled={!canWrite}
          onClick={() => onOpenStudio(agent, 'forge')}
        >
          <Sparkles size={13} />
        </button>
        <button
          type="button"
          className="tm-act"
          title="修订历史与回滚"
          disabled={!canWrite}
          onClick={() => onOpenStudio(agent, 'revs')}
        >
          <History size={13} />
        </button>
        <button
          type="button"
          className="tm-act"
          title="导出为 .md（Claude subagent 格式）"
          onClick={() => onExportMd(agent)}
        >
          <Download size={13} />
        </button>
        <button
          type="button"
          className="tm-act tm-act-danger"
          title="删除"
          disabled={!canWrite || deleting}
          onClick={() => onDelete(agent.id)}
        >
          <X size={13} />
        </button>
      </div>

      {/* 紧凑单行执行引擎条 */}
      <div className="tm-engine-strip">
        <span className="tm-eng-chip">平台 <strong>{agent.backend}</strong></span>
        <span className="tm-eng-sep">·</span>
        <span className="tm-eng-chip tm-mono">{agent.model || '平台默认'}</span>
        <span className="tm-eng-sep">·</span>
        <span className="tm-eng-chip">思考 <strong>{thinkLabel}</strong></span>
        {preset && (
          <>
            <span className="tm-eng-sep">·</span>
            <span className="tm-eng-chip" title={`连接：${preset.name} · ${preset.baseURL}`}>
              预设 <strong>{preset.name}</strong>
            </span>
          </>
        )}
        {agent.sharedWorkspace && (
          <>
            <span className="tm-eng-sep">·</span>
            <span className="tm-eng-chip is-readonly">只读共享</span>
          </>
        )}
        {(agent.attachedMcpServers?.length ?? 0) > 0 && (
          <>
            <span className="tm-eng-sep">·</span>
            <span
              className="tm-eng-chip"
              title={`会话级挂载 MCP：${agent.attachedMcpServers!.join('、')}`}
            >
              MCP <strong>{agent.attachedMcpServers!.length}</strong>
            </span>
          </>
        )}
      </div>

      {/* 双行协作关系区：⚡ 可驱使 + 💬 可咨询 */}
      <div className="tm-relations">
        <div className="tm-rel-row">
          <span className="tm-rel-label is-sub"><Zap size={11} aria-hidden="true" />可驱使</span>
          {subAgents.length > 0 ? (
            <>
              {subAgents.slice(0, MAX_REL_PILLS).map((sub) => (
                <span
                  key={sub.id}
                  className={`tm-rel-pill ${sub.isPublic ? 'is-public' : ''}`}
                  title={sub.isPublic ? '公共队员：自动加入所有队长清单' : undefined}
                >
                  <span className="tm-rel-dot" style={{ background: sub.color }} />
                  {sub.name}
                  {sub.isPublic && <span className="tm-public-tag">公共</span>}
                </span>
              ))}
              {subAgents.length > MAX_REL_PILLS && (
                <span className="tm-rel-more">+{subAgents.length - MAX_REL_PILLS}</span>
              )}
            </>
          ) : isLead ? (
            <span className="tm-rel-empty">暂无队员（开启公共队员或勾选后生效）</span>
          ) : (
            <span className="tm-rel-empty">无（单兵/专员）</span>
          )}
        </div>

        <div className="tm-rel-row">
          <span className="tm-rel-label is-con"><MessageCircle size={11} aria-hidden="true" />可咨询</span>
          {conAgents.length > 0 ? (
            <>
              {conAgents.slice(0, MAX_REL_PILLS).map((con) => (
                <span key={con.id} className="tm-rel-pill is-con">
                  <span className="tm-rel-dot" style={{ background: con.color }} />
                  {con.name}
                </span>
              ))}
              {conAgents.length > MAX_REL_PILLS && (
                <span className="tm-rel-more is-con">+{conAgents.length - MAX_REL_PILLS}</span>
              )}
            </>
          ) : (
            <span className="tm-rel-empty">未分配咨询对象</span>
          )}
        </div>
      </div>

      {/* 已停用通用原型快速恢复条 */}
      {agent.mutedPrototypes && agent.mutedPrototypes.length > 0 && (
        <div className="tm-muted-protos" onClick={(e) => e.stopPropagation()}>
          <span>已停用原型：</span>
          {agent.mutedPrototypes.map((pid) => {
            const mp = byId(pid)
            return (
              <button
                key={pid}
                type="button"
                className="tm-muted-chip"
                title="点击恢复启用该通用原型"
                onClick={() => onRestorePrototype(agent.id, pid)}
              >
                {mp?.name ?? pid} · 恢复
              </button>
            )
          })}
        </div>
      )}

      {/* 底部健康率与工作区模式栏 */}
      <div className="tm-card-foot">
        {review && passPct !== null ? (
          <button
            type="button"
            className="tm-health-btn"
            title={`近 ${review.total} 单通过 ${review.passed} / 退回 ${review.failed}（点击查看战绩）`}
            onClick={(e) => {
              e.stopPropagation()
              if (canWrite) onOpenStudio(agent, 'reviews')
            }}
          >
            <span className="tm-health-track">
              <span
                className={`tm-health-fill ${review.highFailureAlert ? 'is-warn' : ''}`}
                style={{ width: `${passPct}%` }}
              />
            </span>
            <span className={review.highFailureAlert ? 'tm-health-warn-text' : undefined}>
              近 {review.total} 单 · {passPct}%{review.highFailureAlert ? ' · 建议调优' : ''}
            </span>
          </button>
        ) : (
          <span className="tm-foot-mode">
            {agent.sharedWorkspace ? '共享只读 · 零建树开销' : '隔离 worktree 执行'}
            {proto ? ` · 源自 ${proto.name}` : ''}
          </span>
        )}
        <span className="tm-enter-link">进入设计<ArrowRight size={11} aria-hidden="true" /></span>
      </div>
    </div>
  )
}
