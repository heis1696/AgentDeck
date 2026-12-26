import type { AgentDraft, EvaluateOutcome } from '../../api'
import { ArrowLeft, Check, Sparkles, X } from 'lucide-react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { briefText } from './constants'

export interface DraftWizardModalProps {
  open: boolean
  stage: 'input' | 'clarify' | 'confirm'
  draftText: string
  draftQuestions: string[]
  draftAnswers: string[]
  draftResult: AgentDraft | null
  draftPicked: Record<string, boolean>
  drafting: boolean
  draftFromImport: boolean
  evaluating: boolean
  evaluation: EvaluateOutcome | null
  canWriteAgents: boolean
  onClose: () => void
  onStageChange: (stage: 'input' | 'clarify' | 'confirm') => void
  onDraftTextChange: (text: string) => void
  onDraftAnswersChange: (answers: string[]) => void
  onTogglePick: (key: string) => void
  onRunDraft: (answers?: string[]) => void
  onRunEvaluate: () => void
  onApplyDraft: () => void
}

export function DraftWizardModal({
  open,
  stage,
  draftText,
  draftQuestions,
  draftAnswers,
  draftResult,
  draftPicked,
  drafting,
  draftFromImport,
  evaluating,
  evaluation,
  canWriteAgents,
  onClose,
  onStageChange,
  onDraftTextChange,
  onDraftAnswersChange,
  onTogglePick,
  onRunDraft,
  onRunEvaluate,
  onApplyDraft
}: DraftWizardModalProps) {
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => { if (!drafting) onClose() },
    kind: 'modal',
    name: 'agent-draft',
    trap: true
  })

  if (!open) return null

  const draftPickCount =
    1 + (['role', 'systemPrompt', 'note', 'model', 'color'] as const).filter((k) => draftPicked[k]).length

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(e) => { if (!drafting && e.target === e.currentTarget) onClose() }}
    >
      <div className="dialog as-draft-dialog">
        {stage === 'input' && (
          <>
            <h2><Sparkles size={14} aria-hidden="true" />从描述生成 Agent</h2>
            <label className="field">
              <span>描述（职责 / 专长 / 风格，一句话即可）</span>
              <textarea
                value={draftText}
                onChange={(e) => onDraftTextChange(e.target.value)}
                rows={4}
                placeholder="如：一个擅长 React 单测、用中文汇报的严谨工程师"
                autoFocus
                disabled={drafting}
              />
            </label>
            <div className="dialog-footer">
              <span className="hint">由「锻造师」生成——引擎即锻造师的平台/模型；描述含糊它会先追问</span>
              <div className="as-modal-acts">
                <button className="btn" type="button" onClick={onClose} disabled={drafting}>取消</button>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => onRunDraft()}
                  disabled={!draftText.trim() || drafting}
                >
                  {drafting ? '生成中…（最长 90 秒）' : '生成草稿'}
                </button>
              </div>
            </div>
          </>
        )}

        {stage === 'clarify' && (
          <>
            <h2>锻造师想先确认几件事</h2>
            {draftQuestions.map((q, i) => (
              <label className="field" key={i}>
                <span>{q}</span>
                <input
                  value={draftAnswers[i] ?? ''}
                  onChange={(e) => onDraftAnswersChange(draftAnswers.map((a, j) => (j === i ? e.target.value : a)))}
                  disabled={drafting}
                />
              </label>
            ))}
            <div className="dialog-footer">
              <span className="hint">回答可留空——留空即按锻造师自己的理解生成</span>
              <div className="as-modal-acts">
                <button className="btn" type="button" onClick={() => onStageChange('input')} disabled={drafting}>
                  <ArrowLeft size={12} aria-hidden="true" />
                  改描述
                </button>
                <button className="btn" type="button" onClick={() => onRunDraft([])} disabled={drafting}>
                  跳过追问
                </button>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => onRunDraft(draftAnswers.map((a) => a.trim()))}
                  disabled={drafting}
                >
                  {drafting ? '生成中…' : '带回答生成'}
                </button>
              </div>
            </div>
          </>
        )}

        {stage === 'confirm' && draftResult && (
          <>
            <h2>草稿已生成——确认要填入工作台的字段</h2>
            <div className="field">
              <span>名字（必填，始终填入）</span>
              <span className="hint">{draftResult.name}</span>
            </div>
            {(
              [
                ['role', '定位', draftResult.role ?? ''],
                ['systemPrompt', '系统提示词', draftResult.systemPrompt],
                ['note', '备注', draftResult.note ?? ''],
                ['model', '模型', draftResult.model ?? ''],
                ['color', '头像色', draftResult.color]
              ] as Array<[string, string, string]>
            ).map(([key, label, value]) => (
              <div className="field" key={key}>
                <span>{label}{draftPicked[key] ? '' : '（不填入）'}</span>
                <div className="as-draft-pick-row">
                  <span className={`hint as-draft-pick-val ${draftPicked[key] ? '' : 'is-skipped'}`}>
                    {briefText(value) || '—'}
                  </span>
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => onTogglePick(key)}
                  >
                    {draftPicked[key] ? (
                      <>
                        <Check size={12} aria-hidden="true" />
                        填入
                      </>
                    ) : '已跳过'}
                  </button>
                </div>
              </div>
            ))}

            {evaluation && (
              <div className="field as-eval-box">
                <span>
                  触发评测 · 命中 {Math.round(evaluation.passRate * 100)}%（
                  {evaluation.verdicts.filter((v) => v.matched === v.shouldMatch).length}/{evaluation.verdicts.length}）
                </span>
                <div className="as-eval-list">
                  {evaluation.verdicts.map((v, i) => (
                    <span key={i} className={`hint as-eval-verdict ${v.matched === v.shouldMatch ? 'is-ok' : 'is-miss'}`}>
                      {v.matched === v.shouldMatch ? <Check size={11} aria-hidden="true" /> : <X size={11} aria-hidden="true" />}
                      <span>{v.input}（应{v.shouldMatch ? '接' : '不接'} · 判{v.matched ? '接' : '不接'}）</span>
                    </span>
                  ))}
                  {evaluation.suggestion && <span className="hint">建议：{evaluation.suggestion}</span>}
                </div>
              </div>
            )}

            <div className="dialog-footer">
              <span className="hint">将填入 {draftPickCount}/6 个字段——进入设计工作台后可继续细调</span>
              <div className="as-modal-acts">
                <button className="btn" type="button" onClick={onRunEvaluate} disabled={evaluating}>
                  {evaluating ? '评测中…' : '评测路由'}
                </button>
                {!draftFromImport && (
                  <button className="btn" type="button" onClick={() => onStageChange('input')}>
                    重新生成
                  </button>
                )}
                <button
                  className="btn primary"
                  type="button"
                  onClick={onApplyDraft}
                  disabled={!canWriteAgents}
                >
                  {draftPickCount === 1 ? '只填入名字' : '填入设计工作台'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
