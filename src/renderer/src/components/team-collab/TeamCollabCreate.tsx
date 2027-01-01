import { useId } from 'react'
import { UsersRound } from 'lucide-react'
import type { AgentInfo } from '../../../../shared/contracts'
import type { GroupDraft, PlanDraft } from './createDraft'
import './team-collab-create.css'

export function TeamCollabCreate({ enabled, busy, continuousRelay, plan, coordinator, captains, agents, error, onToggle, onChange }: {
  enabled: boolean
  busy: boolean
  continuousRelay: boolean
  plan: PlanDraft
  coordinator?: AgentInfo
  captains: readonly AgentInfo[]
  agents: readonly AgentInfo[]
  error?: string
  onToggle: () => void
  onChange: (plan: PlanDraft) => void
}) {
  const id = useId()
  const panelId = `${id}-plan`
  const errorId = `${id}-error`
  const selectedIds = new Set(plan.groups.map(({ captainId }) => captainId))
  const selectableIds = new Set(captains.map(({ id }) => id))
  const nameFor = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id
  const toggleCaptain = (captainId: string) => {
    const groups = selectedIds.has(captainId)
      ? plan.groups.filter((group) => group.captainId !== captainId).map((group) => ({
          ...group, dependsOn: group.dependsOn.filter((dependency) => dependency !== captainId)
        }))
      : [...plan.groups, { captainId, responsibility: '', acceptance: '', writeScope: '', dependsOn: [] }]
    onChange({ ...plan, groups })
  }
  const changeGroup = (captainId: string, patch: Partial<Omit<GroupDraft, 'captainId'>>) => onChange({
    ...plan, groups: plan.groups.map((group) => group.captainId === captainId ? { ...group, ...patch } : group)
  })
  const unavailable = plan.groups.filter(({ captainId }) => !selectableIds.has(captainId))

  return (
    <div className="team-collab-create">
      <button type="button" className="suggest-chip team-collab-toggle" aria-pressed={enabled}
        aria-controls={enabled ? panelId : undefined} aria-describedby={continuousRelay || error ? errorId : undefined}
        disabled={busy || (!enabled && continuousRelay)} onClick={onToggle}>
        <UsersRound size={14} aria-hidden="true" /> 联合攻坚
      </button>
      {enabled && (
        <section id={panelId} className="team-collab-panel" aria-label="联合攻坚设置">
          <p className="team-collab-coordinator">总协调 <strong>{coordinator?.name ?? '请选择'}</strong></p>
          <div className="team-collab-editor" role="region" aria-label="联合攻坚计划" tabIndex={0}>
            <fieldset className="team-collab-fields" disabled={busy}>
              <fieldset className="team-collab-choices">
                <legend>计划方式</legend>
                <div className="team-collab-options">
                  <label className="team-collab-choice"><input type="radio" name={`${id}-mode`} checked={plan.mode === 'negotiated'} onChange={() => onChange({ ...plan, mode: 'negotiated' })} />协商计划</label>
                  <label className="team-collab-choice"><input type="radio" name={`${id}-mode`} checked={plan.mode === 'manual'} onChange={() => onChange({ ...plan, mode: 'manual' })} />手动分工</label>
                </div>
              </fieldset>
              <fieldset className="team-collab-choices">
                <legend>协作队长 · 已选 {selectedIds.size} 位</legend>
                <div className="team-collab-options">
                  {captains.map(({ id, name }) => (
                    <label key={id} className="team-collab-choice"><input type="checkbox" checked={selectedIds.has(id)} onChange={() => toggleCaptain(id)} />{name}</label>
                  ))}
                  {unavailable.map(({ captainId }) => (
                    <label key={captainId} className="team-collab-choice"><input type="checkbox" checked onChange={() => toggleCaptain(captainId)} />{nameFor(captainId)}（不可用）</label>
                  ))}
                  {!captains.length && <span className="hint">当前工作区没有其他可选队长。</span>}
                </div>
              </fieldset>
              {plan.mode === 'manual' && (
                <>
                  {plan.groups.map(({ captainId, responsibility, acceptance, writeScope, dependsOn }) => (
                    <fieldset className="team-collab-group" key={captainId}>
                      <legend>{nameFor(captainId)}</legend>
                      <label className="team-collab-field">职责
                        <textarea rows={2} value={responsibility} onChange={(e) => changeGroup(captainId, { responsibility: e.target.value })} />
                      </label>
                      <label className="team-collab-field">验收条件（每行一条）
                        <textarea rows={2} value={acceptance} onChange={(e) => changeGroup(captainId, { acceptance: e.target.value })} />
                      </label>
                      <label className="team-collab-field">写入范围（每行一条，目录以 / 结尾）
                        <textarea rows={2} value={writeScope} onChange={(e) => changeGroup(captainId, { writeScope: e.target.value })} />
                      </label>
                      {plan.groups.length > 1 && (
                        <fieldset className="team-collab-choices">
                          <legend>前置依赖</legend>
                          <div className="team-collab-options">
                            {plan.groups.filter((group) => group.captainId !== captainId).map(({ captainId: dependency }) => (
                              <label key={dependency} className="team-collab-choice">
                                <input type="checkbox" checked={dependsOn.includes(dependency)} onChange={(event) => changeGroup(captainId, {
                                  dependsOn: event.target.checked ? [...dependsOn, dependency] : dependsOn.filter((id) => id !== dependency)
                                })} />{nameFor(dependency)}
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      )}
                    </fieldset>
                  ))}
                  <label className="team-collab-field">总协调写入范围（每行一条，目录以 / 结尾）
                    <textarea rows={2} value={plan.coordinatorScope} onChange={(e) => onChange({ ...plan, coordinatorScope: e.target.value })} />
                  </label>
                  <label className="team-collab-field">共享文件（每行一个文件，须有唯一归属）
                    <textarea rows={2} value={plan.sharedFiles} onChange={(e) => onChange({ ...plan, sharedFiles: e.target.value })} />
                  </label>
                </>
              )}
            </fieldset>
          </div>
          {error && <p id={errorId} className="field-error team-collab-status" role="status">{error}</p>}
        </section>
      )}
      {!enabled && continuousRelay && <span id={errorId} className="hint team-collab-status">关闭持续施工后可开启联合攻坚。</span>}
    </div>
  )
}
