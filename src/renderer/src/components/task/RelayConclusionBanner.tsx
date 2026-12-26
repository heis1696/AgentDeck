import { AlertTriangle, Check, CheckCircle2, Circle, FastForward, HelpCircle, MessageSquare, PauseCircle } from 'lucide-react'
import type { RelayConclusion } from '../../../../shared/family'
import type { IssueStatus } from '../../../../shared/types'
import { fmtTime } from '../../api'

/** 收官横幅状态：结构化三态 + 未声明兜底态（conclusion 缺失时） */
export type RelayEndState = RelayConclusion['status'] | 'undeclared'

export interface RelayConclusionBannerProps {
  state: RelayEndState
  /** 当前收官所在棒次（从 1 计） */
  stage: number
  /** 接力链总棒数 */
  totalStages: number
  conclusion?: RelayConclusion
  /** 家族顶层 Issue 工作流状态（all_done 态用于「标记 Issue 完成」/已归档切换） */
  issueStatus?: IssueStatus
  /** 防双击禁用态 */
  busy?: boolean
  onMarkIssueDone?: () => void
  onRelayNext?: () => void
  onFocusComposer?: () => void
  onCheckRemaining?: () => void
}

interface RelayEndCopy {
  badge: string
  title: string
  meta?: string
  summary?: string
  phaseLabel?: string
  phases?: string[]
  phaseKind: 'done' | 'rem'
  phaseMark?: string
}

const UNDECLARED_SUMMARY =
  '本棒既未发起下一阶段接力，也未提交显式收官声明——可能已全部完工，也可能遗漏了计划中的后续阶段。点击右侧按钮可一键核验并补全跨阶段总览。'

function buildCopy(
  state: RelayEndState,
  stage: number,
  totalStages: number,
  conclusion?: RelayConclusion
): RelayEndCopy {
  switch (state) {
    case 'all_done':
      return {
        badge: '全部施工完成',
        title: '接力链全部阶段已收官',
        meta: `共 ${totalStages} 棒${conclusion?.declaredAt ? ` · ${fmtTime(conclusion.declaredAt)}` : ''}`,
        summary: conclusion?.summary,
        phaseLabel: '已完成阶段',
        phases: conclusion?.completedPhases,
        phaseKind: 'done',
        phaseMark: '✓'
      }
    case 'paused':
      return {
        badge: '施工暂止',
        title: `暂止于第 ${stage} 棒 · 等待确认后续`,
        meta: `${stage} / ${totalStages} 棒`,
        summary: conclusion?.summary,
        phaseLabel: '剩余阶段',
        phases: conclusion?.remainingPhases,
        phaseKind: 'rem',
        phaseMark: '○'
      }
    case 'blocked':
      return {
        badge: '施工受阻',
        title: `受阻于第 ${stage} 棒 · 仍有未完成阶段`,
        summary: conclusion?.summary,
        phaseLabel: '剩余阶段',
        phases: conclusion?.remainingPhases,
        phaseKind: 'rem',
        phaseMark: '○'
      }
    case 'undeclared':
      return {
        badge: '未声明是否完工',
        title: `第 ${stage} 棒已结束，但未收到整单收官结论`,
        summary: UNDECLARED_SUMMARY,
        phaseKind: 'rem'
      }
  }
}

/**
 * 链尾对称收官卡（四态标准，视觉基准 docs/plan/family-relay-notes-prototype.html §1.3）：
 * 接力链最后一棒已完成时展示在对话流下方、输入框上方，把「整单是否完工」从沉默歧义变成
 * 显式绿/琥珀/红/紫四态 + 一键后续动作。
 */
export function RelayConclusionBanner({
  state,
  stage,
  totalStages,
  conclusion,
  issueStatus,
  busy = false,
  onMarkIssueDone,
  onRelayNext,
  onFocusComposer,
  onCheckRemaining
}: RelayConclusionBannerProps) {
  const copy = buildCopy(state, stage, totalStages, conclusion)

  const badgeIcon = state === 'all_done'
    ? <CheckCircle2 size={12} aria-hidden="true" />
    : state === 'paused'
      ? <PauseCircle size={12} aria-hidden="true" />
      : state === 'blocked'
        ? <AlertTriangle size={12} aria-hidden="true" />
        : <HelpCircle size={12} aria-hidden="true" />

  const actions = state === 'all_done' ? (
    issueStatus === 'done' ? (
      <span className="relay-end-archived">
        <CheckCircle2 size={12} aria-hidden="true" /> Issue 已归档完成
      </span>
    ) : (
      <button type="button" className="btn done-cta" disabled={busy} onClick={onMarkIssueDone}>
        <CheckCircle2 size={13} aria-hidden="true" /> 标记 Issue 完成
      </button>
    )
  ) : state === 'paused' ? (
    <button type="button" className="btn warn-cta" disabled={busy} onClick={onRelayNext}>
      <FastForward size={13} aria-hidden="true" /> 接力下一阶段
    </button>
  ) : state === 'blocked' ? (
    <button type="button" className="btn" disabled={busy} onClick={onFocusComposer}>
      <MessageSquare size={13} aria-hidden="true" /> 继续追问排障
    </button>
  ) : (
    <button type="button" className="btn violet-cta" disabled={busy} onClick={onCheckRemaining}>
      <HelpCircle size={13} aria-hidden="true" /> 核对剩余阶段并收尾
    </button>
  )

  const phases = copy.phases?.length ? copy.phases : null

  return (
    <section className={`relay-end-banner is-${state.replace('_', '-')}`} role="status" aria-live="polite">
      <div className="relay-end-top">
        <div className="relay-end-head">
          <span className="relay-end-badge">{badgeIcon}{copy.badge}</span>
          <span className="relay-end-title">{copy.title}</span>
          {copy.meta && <span className="relay-end-meta">{copy.meta}</span>}
        </div>
        <div className="relay-end-actions">{actions}</div>
      </div>
      {copy.summary && <p className="relay-end-summary">{copy.summary}</p>}
      {phases && (
        <div className="relay-end-phases">
          <span className="relay-phase-label">{copy.phaseLabel}：</span>
          {phases.map((phase) => (
            <span key={phase} className={`relay-phase-chip is-${copy.phaseKind}`}>
              {copy.phaseKind === 'done' ? <Check size={11} aria-hidden="true" /> : <Circle size={11} aria-hidden="true" />}
              {phase}
            </span>
          ))}
        </div>
      )}
    </section>
  )
}
