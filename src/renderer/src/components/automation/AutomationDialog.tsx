import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import {
  AGENT_THINKING_VALUES,
  BACKEND_IDS,
  type AgentThinking,
  type PatrolChangeGate,
  type PatrolSchedule,
  type PlaybookVariable
} from '../../../../shared/types'
import { isSystemAgent } from '../../../../shared/triage'
import { bridge, type AgentInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import {
  type AutomationFormDraft,
  ACTIVE_WORKSPACE_TOKEN,
  basenameOfPath,
  extractPromptVariableKeys
} from './automationModel'
import { AutomationDraftPreview, deriveAutomationDraftPlan, serializeDraftSnapshot } from './AutomationDraftPreview'

export type { AutomationFormDraft } from './automationModel'

export const DEFAULT_FORM_DRAFT: AutomationFormDraft = {
  editingId: null,
  kind: 'patrol',
  name: '',
  description: '',
  prompt: '',
  workdir: '',
  agentId: '',
  thinking: '',
  scheduleMode: 'interval',
  scheduleMinutes: 60,
  scheduleHour: 9,
  scheduleMinute: 30,
  missedPolicy: 'skip',
  changeGate: 'git_new_commit',
  quotaGuard: 'tier3',
  outputSelect: 'issue',
  pinned: true,
  variables: [],
  enabled: true
}

export function AutomationDialog({
  open,
  draft,
  onChange,
  onClose,
  onSubmit,
  agents,
  workspaceOptions,
  activeWorkspace,
  submitting,
  isCurrentSubmitting,
  hasBackgroundSubmitting,
  submitError
}: {
  open: boolean
  draft: AutomationFormDraft
  onChange: (updater: (prev: AutomationFormDraft) => AutomationFormDraft) => void
  onClose: () => void
  onSubmit: () => void
  agents: AgentInfo[]
  workspaceOptions: string[]
  activeWorkspace: string
  submitting: boolean
  isCurrentSubmitting: boolean
  hasBackgroundSubmitting: boolean
  submitError: string | null
}) {
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'automation-form',
    trap: true
  })

  const [previewKey, setPreviewKey] = useState<string | null>(null)
  const previewMode = open && previewKey !== null && previewKey === serializeDraftSnapshot(draft, activeWorkspace)
  useEffect(() => {
    if (!previewMode) setPreviewKey(null)
  }, [previewMode])

  const enterPreview = () => setPreviewKey(serializeDraftSnapshot(draft, activeWorkspace))
  const exitPreview = () => setPreviewKey(null)

  if (!open) return null

  const isEdit = Boolean(draft.editingId)
  const patch = (partial: Partial<AutomationFormDraft>) => {
    onChange((prev) => ({ ...prev, ...partial }))
  }

  // 预演确认保存与原表单保存按钮完全同口径：同一禁用条件、同一 onSubmit、同一文案规则
  const plan = previewMode ? deriveAutomationDraftPlan(draft, agents, activeWorkspace) : null
  const confirmDisabled = !draft.name.trim() || !draft.prompt.trim() || submitting
  const previewConfirmLabel = isCurrentSubmitting
    ? (isEdit ? '保存中…' : '创建中…')
    : (isEdit ? '确认保存' : '确认创建')

  const pickWorkdir = async () => {
    const dir = await bridge.pickDir()
    if (dir) patch({ workdir: dir })
  }

  const addVariable = () => {
    const idx = draft.variables.length + 1
    patch({
      variables: [
        ...draft.variables,
        { key: `var_${idx}`, label: `参数 ${idx}`, defaultValue: '', required: false }
      ]
    })
  }

  const syncVariablesFromPrompt = () => {
    const keys = extractPromptVariableKeys(draft.prompt)
    if (keys.length === 0) return
    const existing = new Set(draft.variables.map((v) => v.key))
    const appended = keys
      .filter((k) => !existing.has(k))
      .map((k): PlaybookVariable => ({ key: k, label: k, defaultValue: '' }))
    if (appended.length > 0) {
      patch({ variables: [...draft.variables, ...appended] })
    }
  }

  const updateVar = (index: number, next: Partial<PlaybookVariable>) => {
    patch({
      variables: draft.variables.map((item, i) => (i === index ? { ...item, ...next } : item))
    })
  }

  const removeVar = (index: number) => {
    patch({
      variables: draft.variables.filter((_, i) => i !== index)
    })
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="dialog automation-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? '编辑自动化' : '新建自动化'}
      >
        <div className="ad-dialog-head">
          <h2>{isEdit ? '编辑自动化' : '新建自动化'}</h2>
          {/* 预演模式下收起类型切换：预演是只读检查，不提供任何会改动草稿的控件 */}
          {!previewMode && (
            <div className="ad-kind-switch" role="tablist" aria-label="自动化类型">
              <button
                type="button"
                role="tab"
                aria-selected={draft.kind === 'patrol'}
                className={`ad-kind-btn ${draft.kind === 'patrol' ? 'active' : ''}`}
                onClick={() => patch({ kind: 'patrol' })}
              >
                智能值班 Patrol
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={draft.kind === 'playbook'}
                className={`ad-kind-btn ${draft.kind === 'playbook' ? 'active' : ''}`}
                onClick={() => patch({ kind: 'playbook' })}
              >
                工程剧本 Playbook
              </button>
            </div>
          )}
        </div>

        {previewMode && plan ? (
          <AutomationDraftPreview
            plan={plan}
            confirmLabel={previewConfirmLabel}
            confirmDisabled={confirmDisabled}
            onBack={exitPreview}
            onConfirm={() => { exitPreview(); onSubmit() }}
          />
        ) : (
          <>
        <label className="field">
          <span>名称</span>
          <input
            value={draft.name}
            onChange={(event) => patch({ name: event.target.value })}
            placeholder={draft.kind === 'playbook' ? '例如：发版前全量门禁' : '例如：主分支质量巡检'}
            autoFocus
          />
        </label>

        <label className="field">
          <span>说明（可选）</span>
          <input
            value={draft.description}
            onChange={(event) => patch({ description: event.target.value })}
            placeholder="一句话说明用途与触发预期"
          />
        </label>

        <label className="field">
          <span>提示词{draft.kind === 'playbook' ? '（支持 {{变量名}} 占位符）' : ''}</span>
          <textarea
            value={draft.prompt}
            onChange={(event) => patch({ prompt: event.target.value })}
            rows={4}
            placeholder={draft.kind === 'playbook' ? '例如：核验 {{branch}} 分支并生成发布说明…' : '输入每次自动执行的任务提示词…'}
          />
        </label>

        <label className="field">
          <span>工作目录</span>
          <div className="ad-workdir-input-row">
            <input
              value={draft.workdir}
              onChange={(event) => patch({ workdir: event.target.value })}
              placeholder={draft.kind === 'playbook' ? '本地目录路径，或填写 __active_workspace__ 跟随当前工作区' : '必填：有效非空本地项目路径'}
            />
            <button type="button" className="btn sm" onClick={() => void pickWorkdir()}>
              浏览…
            </button>
          </div>
        </label>

        {(workspaceOptions.length > 0 || draft.kind === 'playbook') && (
          <div className="ad-ws-quick-row">
            {draft.kind === 'playbook' && (
              <button
                type="button"
                className={`ad-ws-chip ${draft.workdir === ACTIVE_WORKSPACE_TOKEN ? 'active' : ''}`}
                onClick={() => patch({ workdir: ACTIVE_WORKSPACE_TOKEN })}
              >
                跟随当前工作区{activeWorkspace ? ` (${basenameOfPath(activeWorkspace)})` : ''}
              </button>
            )}
            {workspaceOptions.slice(0, 4).map((dir) => (
              <button
                key={dir}
                type="button"
                className={`ad-ws-chip ${draft.workdir === dir ? 'active' : ''}`}
                title={dir}
                onClick={() => patch({ workdir: dir })}
              >
                {basenameOfPath(dir)}
              </button>
            ))}
          </div>
        )}

        <div className="automation-form-grid">
          <label className="field">
            <span>执行 Agent</span>
            <select value={draft.agentId} onChange={(event) => patch({ agentId: event.target.value })}>
              <option value="">默认（zcode · 无身份）</option>
              {BACKEND_IDS.filter((b) => agents.some((agent) => agent.backend === b && !isSystemAgent(agent))).map((b) => (
                <optgroup key={b} label={b}>
                  {agents
                    .filter((agent) => agent.backend === b && !isSystemAgent(agent))
                    .map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}{agent.model ? `（${agent.model}）` : ''}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>

          <label className="field">
            <span>思考档位</span>
            <select
              value={draft.thinking}
              onChange={(event) => patch({ thinking: event.target.value as AgentThinking | '' })}
            >
              <option value="">跟随 Agent 默认</option>
              {AGENT_THINKING_VALUES.map((level) => (
                <option key={level} value={level}>{level}</option>
              ))}
            </select>
          </label>
        </div>

        {draft.kind === 'patrol' ? (
          <>
            <div className="automation-form-grid">
              <label className="field">
                <span>调度模式</span>
                <select
                  value={draft.scheduleMode}
                  onChange={(event) => patch({ scheduleMode: event.target.value as PatrolSchedule['mode'] })}
                >
                  <option value="interval">按固定间隔</option>
                  <option value="daily">每日定时</option>
                  <option value="weekdays">工作日定时（周一至五）</option>
                </select>
              </label>

              {draft.scheduleMode === 'interval' ? (
                <label className="field">
                  <span>间隔（分钟）</span>
                  <input
                    type="number"
                    min={1}
                    max={525600}
                    value={draft.scheduleMinutes}
                    onChange={(event) => patch({ scheduleMinutes: Math.max(1, Number(event.target.value) || 1) })}
                  />
                </label>
              ) : (
                <div className="ad-time-pair">
                  <label className="field">
                    <span>小时 (0-23)</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={draft.scheduleHour}
                      onChange={(event) => patch({ scheduleHour: Math.min(23, Math.max(0, Number(event.target.value) || 0)) })}
                    />
                  </label>
                  <label className="field">
                    <span>分钟 (0-59)</span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      value={draft.scheduleMinute}
                      onChange={(event) => patch({ scheduleMinute: Math.min(59, Math.max(0, Number(event.target.value) || 0)) })}
                    />
                  </label>
                </div>
              )}
            </div>

            <div className="automation-form-grid">
              <label className="field">
                <span>产出</span>
                <select
                  value={draft.outputSelect}
                  onChange={(event) => patch({ outputSelect: event.target.value as AutomationFormDraft['outputSelect'] })}
                >
                  <option value="issue">创建 issue（每次执行）</option>
                  <option value="issue_on_alert">仅异常建 Issue（推荐）</option>
                  <option value="run_only">仅执行（写入历史）</option>
                </select>
              </label>

              <label className="field">
                <span>Git 变动门控</span>
                <select
                  value={draft.changeGate}
                  onChange={(event) => patch({ changeGate: event.target.value as PatrolChangeGate })}
                >
                  <option value="git_new_commit">Git 新提交（零变动跳过）</option>
                  <option value="git_dirty_or_commit">HEAD 或工作区改动</option>
                  <option value="always">总是执行（无门控）</option>
                </select>
              </label>
            </div>

            <div className="automation-form-grid">
              <label className="field">
                <span>配额保护熔断</span>
                <select
                  value={draft.quotaGuard}
                  onChange={(event) => patch({ quotaGuard: event.target.value as AutomationFormDraft['quotaGuard'] })}
                >
                  <option value="tier3">三档告急时熔断（默认）</option>
                  <option value="tier2">二档偏低时熔断</option>
                  <option value="off">关闭配额熔断</option>
                </select>
              </label>

              <label className="field">
                <span>错过触发窗口</span>
                <select
                  value={draft.missedPolicy}
                  onChange={(event) => patch({ missedPolicy: event.target.value as 'skip' | 'run_once' })}
                >
                  <option value="skip">跳过并重算下次</option>
                  <option value="run_once">补跑一次</option>
                </select>
              </label>
            </div>
          </>
        ) : (
          <>
            <div className="automation-form-grid">
              <label className="field">
                <span>产出</span>
                <select
                  value={draft.outputSelect}
                  onChange={(event) => patch({ outputSelect: event.target.value as AutomationFormDraft['outputSelect'] })}
                >
                  <option value="issue">创建 issue（每次执行）</option>
                  <option value="issue_on_alert">仅异常建 Issue</option>
                  <option value="run_only">仅执行（写入历史）</option>
                </select>
              </label>

              <label className="row-field ad-pin-toggle">
                <input
                  type="checkbox"
                  checked={draft.pinned}
                  onChange={(event) => patch({ pinned: event.target.checked })}
                />
                <span>固定到工程剧本启动台底栏</span>
              </label>
            </div>

            <div className="ad-vars-section">
              <div className="ad-vars-head">
                <span>剧本参数变量（启动台句子内嵌可点击修改）</span>
                <div className="ad-vars-actions">
                  <button type="button" className="btn xs ghost" onClick={syncVariablesFromPrompt}>
                    提取 {'{{变量}}'}
                  </button>
                  <button type="button" className="btn xs" onClick={addVariable}>
                    <Plus size={12} /> 添加变量
                  </button>
                </div>
              </div>

              {draft.variables.length > 0 && (
                <div className="ad-vars-list">
                  {draft.variables.map((variable, index) => (
                    <div className="ad-var-row" key={`${index}-${variable.key}`}>
                      <input
                        value={variable.key}
                        onChange={(event) => updateVar(index, { key: event.target.value })}
                        placeholder="变量 key（英文/数字）"
                        title="占位符 key，例如 branch"
                      />
                      <input
                        value={variable.label}
                        onChange={(event) => updateVar(index, { label: event.target.value })}
                        placeholder="展示名称"
                      />
                      <input
                        value={variable.defaultValue ?? ''}
                        onChange={(event) => updateVar(index, { defaultValue: event.target.value })}
                        placeholder="默认值"
                      />
                      <input
                        value={(variable.options ?? []).join(', ')}
                        onChange={(event) => {
                          const opts = event.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean)
                          updateVar(index, { options: opts.length ? opts : undefined })
                        }}
                        placeholder="预设选项（逗号分隔）"
                      />
                      <label className="ad-var-req" title="必填">
                        <input
                          type="checkbox"
                          checked={Boolean(variable.required)}
                          onChange={(event) => updateVar(index, { required: event.target.checked })}
                        />
                        <span>必填</span>
                      </label>
                      <button
                        type="button"
                        className="icon-btn danger-icon"
                        onClick={() => removeVar(index)}
                        title="移除变量"
                        aria-label="移除变量"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {submitError && (
          <p className="probe-fail" role="alert" data-automation-create-error>
            {isEdit ? '保存失败' : '创建失败'}：{submitError}。填写内容仍保留，可直接重试。
          </p>
        )}

        {hasBackgroundSubmitting && (
          <p className="hint" data-automation-create-pending>
            上一次创建仍在进行中，完成后只会刷新列表，不会关闭或清空当前表单。
          </p>
        )}

        <div className="dialog-footer">
          <button type="button" className="btn" disabled={isCurrentSubmitting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn ghost"
            data-automation-draft-enter
            disabled={submitting}
            onClick={enterPreview}
          >
            草稿预演
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!draft.name.trim() || !draft.prompt.trim() || submitting}
            onClick={onSubmit}
          >
            {isCurrentSubmitting ? (isEdit ? '保存中…' : '创建中…') : (isEdit ? '保存' : '创建')}
          </button>
        </div>
          </>
        )}
      </div>
    </div>
  )
}
