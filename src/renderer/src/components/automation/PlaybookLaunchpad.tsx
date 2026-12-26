import { ArrowRight, ChevronDown, CornerDownLeft, Play, Plus, Save, Star, Zap } from 'lucide-react'
import { BACKEND_IDS, type AutomationOutputMode } from '../../../../shared/types'
import { isSystemAgent } from '../../../../shared/triage'
import { bridge, type AgentInfo } from '../../api'
import {
  ACTIVE_WORKSPACE_TOKEN,
  formatAgentFull,
  formatOutputModeLabel,
  interpolatePromptPreview,
  outputPairFromMode,
  type PlaybookItem
} from './automationModel'
import { FavMarkIcon } from './automationIcons'
import type { PopoverSpec } from './InlinePopover'

export interface PlaybookLaunchOverrides {
  workdir?: string
  agentId?: string
  outputMode?: AutomationOutputMode
  variables?: Record<string, string>
}

export function PlaybookLaunchpad({
  playbooks,
  totalPlaybooksCount,
  activeId,
  onSelectActive,
  activeWorkspace,
  workspaceOptions,
  agents,
  overridesById,
  onChangeOverride,
  onOpenPopover,
  onLaunch,
  launching,
  onSaveBuiltin,
  savingBuiltin,
  onEditPlaybook,
  onTogglePin,
  onPromoteToPatrol,
  onCreatePlaybook,
  onOpenAllPlaybooks
}: {
  playbooks: PlaybookItem[]
  totalPlaybooksCount: number
  activeId: string
  onSelectActive: (id: string) => void
  activeWorkspace: string
  workspaceOptions: string[]
  agents: AgentInfo[]
  overridesById: Record<string, PlaybookLaunchOverrides>
  onChangeOverride: (id: string, patch: PlaybookLaunchOverrides) => void
  onOpenPopover: (spec: PopoverSpec) => void
  onLaunch: (item: PlaybookItem, resolved: { workdir: string; agentId?: string; outputMode: AutomationOutputMode; variables: Record<string, string> }) => void
  launching: boolean
  onSaveBuiltin: (item: PlaybookItem, resolved: { workdir: string; agentId?: string; outputMode: AutomationOutputMode; variables: Record<string, string> }) => void
  savingBuiltin: boolean
  onEditPlaybook: (item: PlaybookItem) => void
  onTogglePin: (item: PlaybookItem) => void
  onPromoteToPatrol: (draft: { name: string; description: string; prompt: string; workdir: string; agentId?: string; outputMode: AutomationOutputMode }) => void
  onCreatePlaybook: () => void
  onOpenAllPlaybooks: () => void
}) {
  const active = playbooks.find((item) => item.id === activeId) ?? playbooks[0]
  if (!active) return null

  const ov = overridesById[active.id] ?? {}
  const rawWorkdir = ov.workdir ?? active.workdir
  const resolvedWorkdir = rawWorkdir === ACTIVE_WORKSPACE_TOKEN ? activeWorkspace : rawWorkdir
  const workdirDisplay = rawWorkdir === ACTIVE_WORKSPACE_TOKEN
    ? (activeWorkspace ? activeWorkspace : '跟随当前工作区')
    : (rawWorkdir || '未指定目录')

  const selectedAgentId = ov.agentId !== undefined ? ov.agentId : (active.agentId ?? '')
  const selectedOutputMode = ov.outputMode ?? active.outputMode
  const varValues: Record<string, string> = {}
  for (const v of active.variables) {
    varValues[v.key] = ov.variables?.[v.key] ?? v.defaultValue ?? v.options?.[0] ?? ''
  }

  const resolvedState = {
    workdir: resolvedWorkdir,
    agentId: selectedAgentId || undefined,
    outputMode: selectedOutputMode,
    variables: varValues
  }

  const openWorkdirPopover = (anchorEl: HTMLElement) => {
    const options = [
      {
        id: 'active-ws',
        label: activeWorkspace ? `跟随当前工作区 (${activeWorkspace})` : '跟随当前工作区',
        hint: '动态',
        active: rawWorkdir === ACTIVE_WORKSPACE_TOKEN,
        onSelect: () => onChangeOverride(active.id, { workdir: ACTIVE_WORKSPACE_TOKEN })
      },
      ...workspaceOptions.map((dir, index) => ({
        id: `ws-${index}`,
        label: dir,
        active: rawWorkdir !== ACTIVE_WORKSPACE_TOKEN && rawWorkdir === dir,
        onSelect: () => onChangeOverride(active.id, { workdir: dir })
      })),
      {
        id: 'browse-ws',
        label: '浏览本地目录…',
        hint: '选择器',
        active: false,
        onSelect: () => {
          void bridge.pickDir().then((picked) => {
            if (picked) onChangeOverride(active.id, { workdir: picked })
          })
        }
      }
    ]
    onOpenPopover({
      id: `lp-workdir-${active.id}`,
      anchorEl,
      title: '切换剧本执行工作区',
      options,
      customInput: {
        placeholder: '输入本地目录路径…',
        initialValue: resolvedWorkdir,
        applyLabel: '确定',
        onApply: (val) => onChangeOverride(active.id, { workdir: val })
      }
    })
  }

  const openVarPopover = (anchorEl: HTMLElement, key: string) => {
    const def = active.variables.find((v) => v.key === key)
    const curVal = varValues[key] ?? ''
    const presets = def?.options ?? (def?.defaultValue ? [def.defaultValue] : [])
    onOpenPopover({
      id: `lp-var-${active.id}-${key}`,
      anchorEl,
      title: `设置「${def?.label ?? key}」`,
      options: presets.map((opt, idx) => ({
        id: `opt-${idx}`,
        label: opt,
        active: opt === curVal,
        onSelect: () => onChangeOverride(active.id, { variables: { ...ov.variables, [key]: opt } })
      })),
      customInput: {
        placeholder: def?.placeholder || `输入${def?.label ?? key}…`,
        initialValue: curVal,
        applyLabel: '应用',
        onApply: (val) => onChangeOverride(active.id, { variables: { ...ov.variables, [key]: val } })
      }
    })
  }

  const openAgentPopover = (anchorEl: HTMLElement) => {
    const assignable = BACKEND_IDS.flatMap((backend) =>
      agents.filter((agent) => agent.backend === backend && !isSystemAgent(agent))
    )
    onOpenPopover({
      id: `lp-agent-${active.id}`,
      anchorEl,
      title: '切换执行 Agent',
      options: [
        {
          id: 'default-agent',
          label: '默认（zcode · 无身份）',
          active: !selectedAgentId,
          onSelect: () => onChangeOverride(active.id, { agentId: '' })
        },
        ...assignable.map((agent) => ({
          id: agent.id,
          label: agent.name,
          hint: agent.model ? `${agent.backend} · ${agent.model}` : agent.backend,
          active: selectedAgentId === agent.id,
          onSelect: () => onChangeOverride(active.id, { agentId: agent.id })
        }))
      ]
    })
  }

  const openOutputPopover = (anchorEl: HTMLElement) => {
    const modes: Array<{ mode: AutomationOutputMode; label: string; hint: string }> = [
      { mode: 'issue_on_alert', label: '仅异常建 Issue', hint: '推荐 · 降噪' },
      { mode: 'always_issue', label: '每次建 Issue', hint: '建任务卡片' },
      { mode: 'log_only', label: '仅写入历史', hint: '不建 Issue' }
    ]
    onOpenPopover({
      id: `lp-output-${active.id}`,
      anchorEl,
      title: '选择执行产出策略',
      options: modes.map((entry) => ({
        id: entry.mode,
        label: entry.label,
        hint: entry.hint,
        active: selectedOutputMode === entry.mode,
        onSelect: () => {
          onChangeOverride(active.id, { outputMode: entry.mode })
        }
      }))
    })
  }

  const handlePromote = () => {
    const expandedPrompt = interpolatePromptPreview(active.prompt, active.variables, varValues)
    const pair = outputPairFromMode(selectedOutputMode)
    onPromoteToPatrol({
      name: `${active.name}（值班）`,
      description: active.description,
      prompt: expandedPrompt,
      workdir: resolvedWorkdir,
      agentId: selectedAgentId || undefined,
      outputMode: pair.outputMode
    })
  }

  return (
    <section className="ad-section" aria-label="工程剧本启动台">
      <div className="ad-sec-bar">
        <div className="ad-sec-bar-left">
          <h2>工程剧本启动台</h2>
          <span className="ad-sec-summary">直接点击句子里的参数即可就地改参、一步发射</span>
        </div>
        <button type="button" className="btn xs ghost" onClick={onOpenAllPlaybooks} data-open-all-playbooks>
          全部剧本 {totalPlaybooksCount} <ArrowRight size={12} />
        </button>
      </div>

      <div className="ad-launchpad" data-launchpad-active={active.id}>
        <svg className="ad-launchpad-bg-svg" viewBox="0 0 420 170" fill="none" aria-hidden="true">
          <path d="M20 86 H140 C175 86 185 42 228 42 H390" stroke="var(--accent)" strokeOpacity="0.22" strokeWidth="1.2" />
          <path d="M140 86 C175 86 185 128 228 128 H370" stroke="var(--status-running)" strokeOpacity="0.22" strokeWidth="1.2" strokeDasharray="4 5" />
          <circle cx="140" cy="86" r="4" fill="var(--accent)" fillOpacity="0.45" />
          <circle cx="228" cy="42" r="3.5" fill="var(--accent)" fillOpacity="0.5" />
          <circle cx="228" cy="128" r="3.5" fill="var(--status-running)" fillOpacity="0.5" />
        </svg>

        <div className="ad-lp-top">
          <div className="ad-lp-title-group">
            <span className="ad-lp-play-badge" aria-hidden="true"><Play size={12} /></span>
            <strong>{active.name}</strong>
            <span className="ad-lp-meta-text">{active.meta}</span>
            {active.source === 'builtin' && <span className="ad-pill accent">开箱剧本</span>}
          </div>
          <div className="ad-lp-top-actions">
            {active.source === 'builtin' ? (
              <button
                type="button"
                className="btn xs"
                disabled={savingBuiltin}
                onClick={() => onSaveBuiltin(active, resolvedState)}
                data-save-builtin-playbook
              >
                <Save size={12} /> {savingBuiltin ? '保存中…' : '保存为剧本'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => onTogglePin(active)}
                  title={active.pinned ? '取消固定到启动台' : '固定到启动台'}
                >
                  <Star size={12} /> {active.pinned ? '已固定' : '固定'}
                </button>
                <button type="button" className="btn xs ghost" onClick={() => onEditPlaybook(active)}>
                  编辑剧本
                </button>
              </>
            )}
            <button
              type="button"
              className="btn xs ghost"
              onClick={handlePromote}
              title="把当前剧本、执行者与参数直接转成定时守护值班"
              data-promote-patrol
            >
              <Zap size={12} /> 设为智能值班
            </button>
          </div>
        </div>

        <div className="ad-lp-sentence-row">
          <div className="ad-lp-sentence">
            {active.sentence.map((part, index) => {
              if (part.kind === 'text') {
                return <span key={index}>{part.text}</span>
              }
              if (part.kind === 'workdir') {
                return (
                  <button
                    key={`ws-${index}`}
                    type="button"
                    className="ad-inline-token mono"
                    data-pop-trigger
                    data-token-kind="workdir"
                    onClick={(event) => {
                      event.stopPropagation()
                      openWorkdirPopover(event.currentTarget)
                    }}
                  >
                    <span>{workdirDisplay}</span>
                    <ChevronDown className="ad-caret" size={13} aria-hidden="true" />
                  </button>
                )
              }
              if (part.kind === 'agent') {
                return (
                  <button
                    key={`agent-${index}`}
                    type="button"
                    className="ad-inline-token"
                    data-pop-trigger
                    data-token-kind="agent"
                    onClick={(event) => {
                      event.stopPropagation()
                      openAgentPopover(event.currentTarget)
                    }}
                  >
                    <span>{formatAgentFull(selectedAgentId || undefined, agents)}</span>
                    <ChevronDown className="ad-caret" size={13} aria-hidden="true" />
                  </button>
                )
              }
              if (part.kind === 'output') {
                return (
                  <button
                    key={`out-${index}`}
                    type="button"
                    className="ad-inline-token"
                    data-pop-trigger
                    data-token-kind="output"
                    onClick={(event) => {
                      event.stopPropagation()
                      openOutputPopover(event.currentTarget)
                    }}
                  >
                    <span>{formatOutputModeLabel(selectedOutputMode)}</span>
                    <ChevronDown className="ad-caret" size={13} aria-hidden="true" />
                  </button>
                )
              }
              const value = varValues[part.key] || '设置参数'
              return (
                <button
                  key={`var-${part.key}-${index}`}
                  type="button"
                  className={`ad-inline-token ${part.mono ? 'mono' : ''}`}
                  data-pop-trigger
                  data-token-kind="var"
                  data-token-key={part.key}
                  onClick={(event) => {
                    event.stopPropagation()
                    openVarPopover(event.currentTarget, part.key)
                  }}
                >
                  <span>{value}</span>
                  <ChevronDown className="ad-caret" size={13} aria-hidden="true" />
                </button>
              )
            })}
          </div>
          <div className="ad-lp-actions">
            <button
              type="button"
              className="btn primary ad-lp-launch-btn"
              disabled={launching}
              data-launch-playbook
              onClick={() => onLaunch(active, resolvedState)}
            >
              <Play size={14} /> {launching ? '启动中…' : '启动剧本'} <kbd><CornerDownLeft size={11} aria-hidden="true" /></kbd>
            </button>
          </div>
        </div>

        <div className="ad-lp-fav-strip">
          <div className="ad-lp-fav-tabs" role="tablist" aria-label="快捷剧本切换">
            {playbooks.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={item.id === active.id}
                className={`ad-lp-fav ${item.id === active.id ? 'active' : ''}`}
                onClick={() => onSelectActive(item.id)}
              >
                <FavMarkIcon mark={item.favMark} />
                {item.favLabel}
              </button>
            ))}
          </div>
          <button type="button" className="btn xs ghost" onClick={onCreatePlaybook} data-new-playbook>
            <Plus size={12} /> 新建剧本
          </button>
        </div>
      </div>
    </section>
  )
}
