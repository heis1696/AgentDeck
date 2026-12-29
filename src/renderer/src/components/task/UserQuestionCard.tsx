import { useRef, useState } from 'react'
import { USER_QUESTION_MAX_CUSTOM_LENGTH, type PendingUserQuestion, type UserQuestionAnswerItem } from '../../../../shared/user-question'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

interface Props {
  taskId: string
  question: PendingUserQuestion
  disabled?: boolean
  onSubmitted?: () => void
  onOpenTask?: () => void
  onRespond?: typeof taskService.answerQuestion
}

export function UserQuestionCard(props: Props) {
  return <QuestionForm key={`${props.taskId}:${props.question.questionId}`} {...props} />
}

function QuestionForm({ taskId, question, disabled = false, onSubmitted, onOpenTask, onRespond = taskService.answerQuestion }: Props) {
  const [answers, setAnswers] = useState<UserQuestionAnswerItem[]>(() => question.questions.map(() => ({ selected: [] })))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const valid = question.questions.every((item, index) => answers[index]?.selected.length || (item.allowCustom && answers[index]?.custom?.trim()))
  const update = (index: number, patch: Partial<UserQuestionAnswerItem>) => {
    setAnswers((previous) => previous.map((answer, i) => i === index ? { ...answer, ...patch } : answer))
  }
  const send = async (action: 'submit' | 'cancel') => {
    if (disabled || inFlight.current || (action === 'submit' && !valid)) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      const input = action === 'cancel'
        ? { questionId: question.questionId, action } as const
        : { questionId: question.questionId, action, answers: answers.map((answer) => ({ selected: answer.selected, ...(answer.custom?.trim() ? { custom: answer.custom.trim() } : {}) })) } as const
      const result = await onRespond(taskId, input)
      if (!result.ok) { setError(result.error || '提交失败，请重试'); return }
      if (action === 'submit' && !onOpenTask) ui.toast.success('已提交选择，Agent 将继续执行')
      onSubmitted?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  return <section className="uq-card" aria-label="等待你的选择">
    <header className="uq-header">
      <span className="uq-badge">等待你的选择</span>
      {question.title && <strong>{question.title}</strong>}
      {question.description && <p>{question.description}</p>}
    </header>
    {question.questions.map((item, index) => <fieldset className="uq-question" key={index} disabled={disabled || busy}>
      <legend>{index + 1}. {item.question} <span className="uq-mode">{item.multiSelect ? '可多选' : '单选'}</span></legend>
      <div className="uq-options" role={item.multiSelect ? 'group' : 'radiogroup'} aria-label={item.question}>
        {item.options.map((option) => {
          const checked = answers[index].selected.includes(option.label)
          return <button type="button" key={option.label} className={`uq-option${checked ? ' is-selected' : ''}`} role={item.multiSelect ? 'checkbox' : 'radio'} aria-checked={checked} onClick={() => {
            const selected = item.multiSelect ? (checked ? answers[index].selected.filter((label) => label !== option.label) : [...answers[index].selected, option.label]) : [option.label]
            update(index, { selected })
          }}>
            <span className="uq-option-label">{option.label} {option.recommended && <span className="uq-recommended">推荐</span>}</span>
            {option.description && <span className="uq-option-description">{option.description}</span>}
          </button>
        })}
      </div>
      {onOpenTask && (item.allowCustom || !item.options.length) && (
        <button type="button" className="btn ghost" onClick={onOpenTask}>在主窗填写回答 ↗</button>
      )}
      {item.allowCustom && !onOpenTask && <label className="uq-custom">其他 / 自定义补充说明
        <textarea value={answers[index].custom ?? ''} maxLength={USER_QUESTION_MAX_CUSTOM_LENGTH} onChange={(event) => update(index, { custom: event.target.value })} rows={2} />
      </label>}
    </fieldset>)}
    {error && <div className="uq-error" role="alert">{error}</div>}
    <footer className="uq-actions">
      <button type="button" className="btn ghost" disabled={disabled || busy} onClick={() => void send('cancel')}>跳过 / 忽略</button>
      <button type="button" className="btn primary" disabled={disabled || busy || !valid} onClick={() => void send('submit')}>{busy ? '提交中…' : '提交选择'}</button>
    </footer>
  </section>
}
