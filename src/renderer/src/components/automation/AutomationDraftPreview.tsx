import type { AgentInfo } from '../../api'
import {
  type AutomationFormDraft,
  ACTIVE_WORKSPACE_TOKEN,
  formatAgentName,
  normalizePlaybookVariables,
  formatGateLabel,
  formatOutputModeLabel,
  formatQuotaLabel,
  formatScheduleLabel,
  outputModeFromSelectValue
} from './automationModel'

/**
 * 自动化表单「草稿预演」：本地只读检查。
 *
 * 语义边界（不可越）：
 * - 仅从原表单白名单字段派生可读计划，不触引擎、不发 IPC、不读文件系统 / 仓库 / 账号
 * - 不运行任务、不检查实时配额或仓库变更；权限与配额熔断只读展示原策略，不提供修改入口
 * - 预演对象绝不参与保存 payload；确认保存必须复用原表单 onSubmit
 */

/** 所有预演面板都必须原样展示的固定免责声明（明确只检查配置） */
export const DRAFT_PREVIEW_DISCLAIMER = '未运行任务，未检查实时配额或仓库变更。'

export interface AutomationDraftPlanLine {
  label: string
  value: string
  /** 该字段在原表单中为空（缺失），保存按钮会与原表单一样保持禁用 */
  missing?: boolean
}

export interface AutomationDraftPlan {
  /** 自动化类型标签（智能值班 Patrol / 工程剧本 Playbook） */
  kindLabel: string
  /** 白名单派生的只读计划行 */
  lines: AutomationDraftPlanLine[]
  /** 阻断保存的缺失项（与原表单保存按钮禁用条件完全一致：名称 / 提示词） */
  missing: string[]
  /** 不阻断保存、但保存后或启动时需要补齐的配置缺口（只看字段本身，不做文件系统探测） */
  attention: string[]
  /** 权限 / 配额熔断的原策略只读说明 */
  policyNote: string
}

/**
 * 捕获「草稿 + 工作区上下文」快照键：进入预演时取一次，
 * 预演期间草稿任一字段或工作区变化即判定失效，自动返回编辑。
 */
export function serializeDraftSnapshot(draft: AutomationFormDraft, activeWorkspace: string): string {
  return JSON.stringify([activeWorkspace, draft])
}

function buildScheduleLabel(draft: AutomationFormDraft): string {
  if (draft.scheduleMode === 'interval') {
    return formatScheduleLabel({ mode: 'interval', minutes: Math.max(1, Math.round(draft.scheduleMinutes || 60)) }, draft.scheduleMinutes)
  }
  return formatScheduleLabel({ mode: draft.scheduleMode, hour: draft.scheduleHour, minute: draft.scheduleMinute }, draft.scheduleMinutes)
}

function buildVariablesLine(vars: AutomationFormDraft['variables']): string {
  if (vars.length === 0) return '无'
  const labels = vars.slice(0, 6).map((v) => `${v.label || v.key}${v.required ? '（必填）' : ''}`)
  const suffix = vars.length > 6 ? ` 等 ${vars.length} 个` : ` 共 ${vars.length} 个`
  return `${labels.join('、')}${suffix}`
}

/** 从原表单白名单派生只读计划；纯函数，无任何副作用 */
export function deriveAutomationDraftPlan(
  draft: AutomationFormDraft,
  agents: AgentInfo[],
  activeWorkspace: string
): AutomationDraftPlan {
  const isPatrol = draft.kind === 'patrol'
  const outputMode = outputModeFromSelectValue(draft.outputSelect).outputMode
  const quotaLabel = formatQuotaLabel(draft.quotaGuard)
  const name = draft.name.trim()
  const prompt = draft.prompt.trim()
  const workdir = draft.workdir.trim()

  const missing: string[] = []
  if (!name) missing.push('名称未填写')
  if (!prompt) missing.push('提示词未填写')

  const attention: string[] = []
  if (!workdir) {
    attention.push(isPatrol ? '工作目录未填写：执行时会被工作目录校验拦截' : '工作目录未填写：启动时需要指定目录')
  } else if (!isPatrol && workdir === ACTIVE_WORKSPACE_TOKEN && !activeWorkspace.trim()) {
    attention.push('跟随当前工作区，但当前未选择工作区上下文')
  }
  const variables = isPatrol ? [] : normalizePlaybookVariables(draft.variables)
  if (!isPatrol) {
    if (variables.length < draft.variables.length) attention.push('保存时会跳过空键、重复键和超过 20 个的参数')
    for (const v of variables) {
      if (v.required && !(v.defaultValue ?? '').trim()) {
        attention.push(`必填参数「${v.label || v.key}」未设默认值，启动时需手动填写`)
      }
    }
  }

  const lines: AutomationDraftPlanLine[] = [
    { label: '名称', value: name || '未填写', missing: !name },
    { label: '工作目录', value: workdir === ACTIVE_WORKSPACE_TOKEN ? '跟随当前工作区' : workdir || '未填写' },
    {
      label: '触发方式',
      value: isPatrol ? buildScheduleLabel(draft) : '手动启动（工程剧本启动台）'
    },
    {
      label: '变更条件',
      value: isPatrol ? formatGateLabel(draft.changeGate) : '无门控 · 手动触发'
    },
    { label: '执行人', value: formatAgentName(draft.agentId || undefined, agents) },
    { label: '输出', value: formatOutputModeLabel(outputMode) }
  ]
  if (isPatrol) {
    lines.push(
      { label: '配额熔断（原策略）', value: quotaLabel },
      { label: '错过触发窗口', value: draft.missedPolicy === 'run_once' ? '补跑一次' : '跳过并重算下次' }
    )
  } else {
    lines.push({ label: '参数变量', value: buildVariablesLine(variables) })
  }

  return {
    kindLabel: isPatrol ? '智能值班 Patrol' : '工程剧本 Playbook',
    lines,
    missing,
    attention,
    policyNote: isPatrol
      ? `权限沿用执行配置 · 配额熔断按原设置执行（${quotaLabel}）`
      : '权限沿用执行配置 · 启动参数以启动台当前设置为准'
  }
}

/**
 * 草稿预演面板：纯展示组件。
 * 只接收派生好的只读计划与两个显式动作（返回编辑 / 确认保存），
 * 不接收 draft、onChange 或任何可写对象 —— 从结构上杜绝「预演改配置」。
 */
export function AutomationDraftPreview({
  plan,
  confirmLabel,
  confirmDisabled,
  onBack,
  onConfirm
}: {
  plan: AutomationDraftPlan
  confirmLabel: string
  confirmDisabled: boolean
  onBack: () => void
  onConfirm: () => void
}) {
  return (
    <section
      className="ad-preview"
      data-automation-draft-preview
      aria-label={`草稿预演：仅检查配置。${DRAFT_PREVIEW_DISCLAIMER}`}
    >
      <header className="ad-preview-head">
        <h3>草稿预演</h3>
        <em>仅检查配置</em>
      </header>

      <dl className="ad-preview-lines">
        {plan.lines.map((line) => (
          <div className="ad-preview-line" key={line.label} data-preview-line={line.label}>
            <dt>{line.label}</dt>
            <dd className={line.missing ? 'is-missing' : ''}>{line.value}</dd>
          </div>
        ))}
      </dl>

      {plan.attention.length > 0 && (
        <ul className="ad-preview-attention" aria-label="待补齐的配置项">
          {plan.attention.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}

      {plan.missing.length > 0 && (
        <ul className="ad-preview-missing" role="alert" aria-label="缺失项">
          {plan.missing.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}

      <aside className="ad-preview-note">
        <span>{plan.policyNote}</span>
        <span>{DRAFT_PREVIEW_DISCLAIMER}</span>
      </aside>

      <footer className="ad-preview-foot">
        <button type="button" className="btn" data-automation-draft-back onClick={onBack}>
          返回编辑
        </button>
        <button
          type="button"
          className="btn primary"
          data-automation-draft-confirm
          disabled={confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </footer>
    </section>
  )
}
