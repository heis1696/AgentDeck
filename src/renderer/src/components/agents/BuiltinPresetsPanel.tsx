import { useMemo } from 'react'
import { Check, Plus, RefreshCw, RotateCcw, Users } from 'lucide-react'
import type { AgentInfo } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { isSystemAgent } from '../../../../shared/triage'

export interface BuiltinPresetsPanelProps {
  visible: boolean
  /** 内置默认队伍（bridge.agents.defaults 的只读快照，挂载时加载一次） */
  defaults: AgentInfo[]
  defaultsLoadState: 'loading' | 'ready' | 'error'
  defaultsError: string | null
  agents: AgentInfo[]
  canWriteAgents: boolean
  onReloadDefaults: () => void
  onAddPreset: (preset: AgentInfo) => void
  onReset: () => void
}

/** 角标与统计共用的待添加数：默认队伍里非系统引擎且 id 不在当前名单中的预置队员个数 */
export function countPendingPresets(defaults: AgentInfo[], agents: AgentInfo[]): number {
  let count = 0
  for (const preset of defaults) {
    if (isSystemAgent(preset)) continue
    if (!agents.some((a) => a.id === preset.id)) count++
  }
  return count
}

/** 预置角色 → 卡片角色标签配色（领队 → is-lead；分析员 → is-specialist；其余 → is-proto） */
function presetRoleClass(role: string | undefined): string {
  if (role === '领队') return 'is-lead'
  if (role === '分析员') return 'is-specialist'
  return 'is-proto'
}

/**
 * 预置队员页签：内置默认队伍的只读影子存档。
 * 被删除的预置队员在这里按需添加（原样追加默认配置），或从底部整队重置回默认队伍。
 */
export function BuiltinPresetsPanel({
  visible,
  defaults,
  defaultsLoadState,
  defaultsError,
  agents,
  canWriteAgents,
  onReloadDefaults,
  onAddPreset,
  onReset
}: BuiltinPresetsPanelProps) {
  // 只放非系统引擎的预置队员；未添加的排前面，已在队伍中的排后面，组内保持默认队伍顺序
  const presets = useMemo(() => {
    const nonSystem = defaults.filter((d) => !isSystemAgent(d))
    const inTeam = nonSystem.filter((p) => agents.some((a) => a.id === p.id))
    const pending = nonSystem.filter((p) => !agents.some((a) => a.id === p.id))
    return [...pending, ...inTeam]
  }, [defaults, agents])
  const pendingCount = useMemo(() => countPendingPresets(defaults, agents), [defaults, agents])

  return (
    <section className={`tm-section tm-builtin-section ${visible ? '' : 'tm-tab-hidden'}`}>
      <div className="tm-subhead">
        <div className="tm-section-title">
          <h3>预置队员</h3>
          <span className="tm-section-desc">
            内置默认队伍，随版本更新。删除过的预置队员在这里重新添加，添加的是默认配置。
          </span>
        </div>
        {defaultsLoadState === 'ready' && (
          <span className="tm-meta">共 {presets.length} 个预置 · <strong>{pendingCount}</strong> 个未添加</span>
        )}
      </div>

      <div className="tm-grid">
        {defaultsLoadState === 'loading' && (
          <EmptyState compact icon={Users} title="预置队员加载中" description="正在读取内置默认队伍。" />
        )}
        {defaultsLoadState === 'error' && (
          <EmptyState
            compact
            icon={Users}
            title="预置队员加载失败"
            description={defaultsError ?? '无法读取内置默认队伍。'}
            action={
              <button className="btn" type="button" onClick={onReloadDefaults}>
                <RefreshCw size={13} /> 重试
              </button>
            }
          />
        )}
        {defaultsLoadState === 'ready' &&
          presets.map((preset) => {
            const current = agents.find((a) => a.id === preset.id)
            const renamed = Boolean(current && current.name !== preset.name)
            const switched = Boolean(current && current.backend && current.backend !== preset.backend)
            const inTeamLabel = current ? `已在队伍中：${current.name}${switched ? `（现走 ${current.backend}）` : ''}` : ''
            return (
              <article
                key={preset.id}
                data-preset-id={preset.id}
                className={`tm-card ${current ? 'is-added' : ''} ${preset.role === '领队' ? 'is-leader' : ''}`}
              >
                <div className="tm-card-top">
                  <div className="agent-avatar" style={{ background: preset.color }}>
                    {preset.name.slice(0, 1)}
                  </div>
                  <div className="tm-id">
                    <div className="tm-name-row">
                      <span className="tm-name" title={preset.name}>{preset.name}</span>
                      <span className={`tm-role-tag ${presetRoleClass(preset.role)}`}>{preset.role}</span>
                    </div>
                    {renamed && <span className="tm-role">队伍中为「{current!.name}」</span>}
                  </div>
                </div>
                <div className="tm-card-foot">
                  <span className="tm-backend">{preset.backend}</span>
                  {current ? (
                    <span className="tm-in-team" title={inTeamLabel}>
                      <Check size={13} aria-hidden="true" />
                      <span className="tm-in-team-text">{inTeamLabel}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!canWriteAgents}
                      onClick={() => onAddPreset(preset)}
                    >
                      <Plus size={12} aria-hidden="true" />
                      添加
                    </button>
                  )}
                </div>
              </article>
            )
          })}
      </div>
      {defaultsLoadState === 'ready' && pendingCount === 0 && (
        <div className="tm-empty">
          <Check size={18} aria-hidden="true" />
          <span>所有预置队员都已在队伍中。</span>
        </div>
      )}

      {/* 危险操作条：整队重置（备份 → 整体换回默认队伍） */}
      <div className="tm-danger">
        <div>
          <div className="tm-danger-title">重置为默认队伍</div>
          <div className="tm-danger-desc">
            把名单整体换回上面的默认队伍：自定义队员、派生队员和领队的下属配置都会被移除。执行前会自动把当前名单备份到{' '}
            <code>agent-backups</code> 目录，之后可用「导入」找回。
          </div>
        </div>
        <button
          type="button"
          className="btn danger"
          disabled={!canWriteAgents || defaultsLoadState !== 'ready'}
          onClick={onReset}
        >
          <RotateCcw size={13} aria-hidden="true" />
          重置为默认队伍
        </button>
      </div>
    </section>
  )
}
