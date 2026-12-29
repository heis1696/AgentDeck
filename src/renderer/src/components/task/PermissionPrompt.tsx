import { useEffect, useMemo, useState } from 'react'
import { Check, ShieldAlert, X } from 'lucide-react'
import {
  formatPermissionScope,
  permissionChoices,
  permissionKey,
  type PermissionChoice,
  type PermissionDecision,
  type PublishedPermission
} from '../../../../shared/permission'
import { fmtDuration } from '../../api'

const RISK_LABEL: Record<string, string> = { low: '低风险', medium: '中风险', high: '高风险', critical: '极高风险' }

interface PermissionPromptProps {
  permission: PublishedPermission
  onAnswer: (decision: PermissionDecision) => void
  busy?: boolean
  onOpenTask?: () => void
}

/**
 * 权限审批横幅：工具名 + 风险等级 + 理由 + 六类协议能力动作。
 * 内部按 brokerId + requestToken 隔离输入态，杜绝跨审批保留选项或拒绝理由。
 */
export function PermissionPrompt(props: PermissionPromptProps) {
  return <PermissionPromptBody key={permissionKey(props.permission)} {...props} />
}

function PermissionPromptBody({ permission, onAnswer, busy = false, onOpenTask }: PermissionPromptProps) {
  const [now, setNow] = useState(() => Date.now())
  const [receivedAt] = useState(() => Date.now())
  const [answersByOption, setAnswersByOption] = useState<Record<string, Record<string, string>>>({})
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [denyReason, setDenyReason] = useState('')
  const since = Number.isFinite(permission.requestedAt) ? permission.requestedAt : receivedAt
  const hasExpiry = Number.isFinite(permission.expiresAt)
  const expired = hasExpiry && now >= permission.expiresAt

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const choices = useMemo(() => permissionChoices(permission), [permission])
  const answerChoices = useMemo(() => choices.filter((choice) => choice.decision === 'answer' && choice.capability?.decision === 'answer'), [choices])
  const approvePlanChoices = useMemo(() => choices.filter((choice) => choice.decision === 'approve_plan' && choice.capability?.decision === 'approve_plan'), [choices])
  const leaveChoices = useMemo(() => choices.filter((choice) => choice.decision === 'leave' && choice.capability?.decision === 'leave'), [choices])
  const hasDeny = useMemo(() => choices.some((choice) => choice.decision === 'deny'), [choices])

  const risk = RISK_LABEL[permission.riskLevel] ?? permission.riskLevel
  const input = useMemo(() => {
    if (permission.input === undefined || permission.input === null) return ''
    if (typeof permission.input === 'string') return permission.input
    try { return JSON.stringify(permission.input, null, 2) }
    catch { return String(permission.input) }
  }, [permission.input])

  const getAnswerValue = (optionId: string, questionId: string) => answersByOption[optionId]?.[questionId] ?? ''

  const isQuestionValid = (question: { choices?: string[] }, value: string) =>
    question.choices ? question.choices.includes(value) : value.trim().length > 0

  const isAnswerOptionReady = (choice: PermissionChoice) => {
    if (choice.capability?.decision !== 'answer') return false
    const map = answersByOption[choice.optionId] ?? {}
    return choice.capability.questions.every((question) => isQuestionValid(question, map[question.id] ?? ''))
  }

  const buildAnswerMap = (choice: PermissionChoice): Record<string, string> | null => {
    if (!isAnswerOptionReady(choice) || choice.capability?.decision !== 'answer') return null
    const map = answersByOption[choice.optionId] ?? {}
    const collected: Record<string, string> = {}
    for (const question of choice.capability.questions) {
      const raw = map[question.id] ?? ''
      const value = question.choices ? raw : raw.trim()
      Object.defineProperty(collected, question.id, { value, enumerable: true, configurable: true, writable: true })
    }
    return collected
  }

  const alwaysButtonLabel = (choice: PermissionChoice) => {
    if (choice.capability?.decision !== 'always') return choice.label
    const scope = choice.capability.scope
    const formatted = formatPermissionScope(scope)
    if (choice.label.includes(formatted)) {
      return choice.label
    }
    return `${choice.label}（${formatted}）`
  }

  const leaveButtonLabel = (choice: PermissionChoice) => {
    if (choice.capability?.decision !== 'leave') return choice.label
    const handler = choice.capability.handler
    return choice.label.includes(handler) ? choice.label : `${choice.label}（${handler}）`
  }

  const submitChoice = (choice: PermissionChoice) => {
    if (busy || expired || (hasExpiry && Date.now() >= permission.expiresAt)) return
    switch (choice.decision) {
      case 'allow':
        onAnswer({ decision: 'allow', optionId: choice.optionId })
        break
      case 'always':
        if (choice.capability?.decision === 'always') {
          onAnswer({ decision: 'always', optionId: choice.optionId, scope: choice.capability.scope })
        }
        break
      case 'answer': {
        if (choice.capability?.decision !== 'answer') break
        const answers = buildAnswerMap(choice)
        if (!answers) {
          const nextTouched: Record<string, boolean> = {}
          for (const question of choice.capability.questions) nextTouched[`${choice.optionId}:${question.id}`] = true
          setTouched((prev) => ({ ...prev, ...nextTouched }))
          break
        }
        onAnswer({ decision: 'answer', optionId: choice.optionId, answers })
        break
      }
      case 'approve_plan':
        if (choice.capability?.decision === 'approve_plan') {
          onAnswer({ decision: 'approve_plan', optionId: choice.optionId, digest: choice.capability.digest, version: choice.capability.version })
        }
        break
      case 'leave':
        if (choice.capability?.decision === 'leave') {
          onAnswer({ decision: 'leave', optionId: choice.optionId })
        }
        break
      case 'deny': {
        const reason = denyReason.trim()
        onAnswer({ decision: 'deny', optionId: choice.optionId, ...(reason ? { reason } : {}) })
        break
      }
    }
  }

  const duplicatePlanReason = Boolean(permission.reason) && approvePlanChoices.some(
    (choice) => choice.capability?.decision === 'approve_plan' && choice.capability.summary === permission.reason
  )

  return (
    <div
      className="permission-banner"
      role="alert"
      aria-live="assertive"
      data-broker-id={permission.brokerId}
      data-request-token={permission.requestToken}
    >
      <div className="permission-info">
        <div className="permission-head">
          <b className="permission-tool"><ShieldAlert size={13} aria-hidden="true" /> {permission.toolName || '工具'}</b>
          {!!permission.riskLevel && <span className={`risk risk-${permission.riskLevel}`}>{risk}</span>}
          {approvePlanChoices.map((choice) => choice.capability?.decision === 'approve_plan' && (
            <span className="mini" key={`plan-ver-${choice.optionId}`} data-plan-version>版本 {choice.capability.version}</span>
          ))}
          <span className="permission-wait" aria-hidden="true">已等待 {fmtDuration(Math.max(0, now - since)) || '0s'}</span>
          <span className="permission-id mono">{permission.brokerId}</span>
        </div>
        {!!permission.reason && !duplicatePlanReason && <div className="permission-reason">{permission.reason}</div>}
        {approvePlanChoices.map((choice) => choice.capability?.decision === 'approve_plan' && (
          <div key={`plan-${choice.optionId}`}>
            <div className="permission-reason" data-plan-summary>{choice.capability.summary}</div>
            <div className="mini" data-plan-digest>计划摘要 <span className="mono">{choice.capability.digest}</span></div>
          </div>
        ))}
        {leaveChoices.map((choice) => choice.capability?.decision === 'leave' && (
          <div className="mini" key={`leave-${choice.optionId}`} data-leave-handler>可交由 {choice.capability.handler} 接管处理</div>
        ))}
        {answerChoices.map((choice) => choice.capability?.decision === 'answer' && (
          <div key={`questions-${choice.optionId}`} data-permission-questions={choice.optionId}>
            {choice.capability.questions.map((question) => {
              const value = getAnswerValue(choice.optionId, question.id)
              const touchKey = `${choice.optionId}:${question.id}`
              const valid = isQuestionValid(question, value)
              const invalid = !!touched[touchKey] && !valid
              if (onOpenTask) {
                return (
                  <div className="permission-pick" key={question.id}>
                    <div>{question.prompt}</div>
                    {question.choices?.map((item) => (
                      <button
                        key={item}
                        type="button"
                        className="btn"
                        aria-pressed={value === item}
                        disabled={busy || expired}
                        onClick={() => setAnswersByOption((prev) => ({
                          ...prev,
                          [choice.optionId]: { ...(prev[choice.optionId] ?? {}), [question.id]: item }
                        }))}
                      >{item}</button>
                    ))}
                  </div>
                )
              }
              return (
                <label className="field" key={question.id} style={{ marginBottom: 0 }}>
                  <span>{question.prompt}</span>
                  {question.choices ? (
                    <select
                      data-question-id={question.id}
                      value={value}
                      disabled={busy || expired}
                      aria-invalid={invalid || undefined}
                      onBlur={() => setTouched((prev) => ({ ...prev, [touchKey]: true }))}
                      onChange={(event) => {
                        const next = event.target.value
                        setAnswersByOption((prev) => ({
                          ...prev,
                          [choice.optionId]: { ...(prev[choice.optionId] ?? {}), [question.id]: next }
                        }))
                      }}
                    >
                      <option value="">请选择…</option>
                      {question.choices.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  ) : (
                    <input
                      type="text"
                      data-question-id={question.id}
                      value={value}
                      placeholder="填写回答"
                      disabled={busy || expired}
                      aria-invalid={invalid || undefined}
                      onBlur={() => setTouched((prev) => ({ ...prev, [touchKey]: true }))}
                      onChange={(event) => {
                        const next = event.target.value
                        setAnswersByOption((prev) => ({
                          ...prev,
                          [choice.optionId]: { ...(prev[choice.optionId] ?? {}), [question.id]: next }
                        }))
                      }}
                    />
                  )}
                  {invalid && <span className="mini" role="status">{question.choices ? '请选择一个选项' : '请填写非空内容'}</span>}
                </label>
              )
            })}
          </div>
        ))}
        {hasExpiry && <div className="mini" aria-live="off">{expired ? '请求已到期，等待确认处理结果。' : `${fmtDuration(Math.max(0, permission.expiresAt - now))} 后未答复将自动拒绝`}</div>}
        {!!input && <details className="permission-input"><summary>查看工具入参</summary><pre>{input}</pre></details>}
        {hasDeny && onOpenTask && (
          <button type="button" className="btn ghost" disabled={busy || expired} onClick={onOpenTask}>在主窗填写拒绝理由 ↗</button>
        )}
        {hasDeny && !onOpenTask && (
          <details className="permission-input">
            <summary>拒绝理由（可选）</summary>
            <label className="field" style={{ marginBottom: 0 }}>
              <input
                type="text"
                data-deny-reason
                value={denyReason}
                disabled={busy || expired}
                placeholder="填写拒绝理由（可选）"
                aria-label="拒绝理由（可选）"
                onChange={(event) => setDenyReason(event.target.value)}
              />
            </label>
          </details>
        )}
      </div>
      <div className="row permission-actions">
        {choices.map((choice) => {
          const needsInput = onOpenTask && choice.capability?.decision === 'answer'
            && choice.capability.questions.some((question) => !question.choices)
          const isAnswer = choice.decision === 'answer'
          const answerReady = !isAnswer || isAnswerOptionReady(choice)
          const isPrimary = choice.decision === 'allow' || choice.decision === 'answer' || choice.decision === 'approve_plan'
          const isDanger = choice.decision === 'deny'
          const label = choice.decision === 'always'
            ? alwaysButtonLabel(choice)
            : choice.decision === 'leave'
              ? leaveButtonLabel(choice)
              : choice.label
          const title = choice.capability?.decision === 'always'
            ? (choice.description ? `${choice.description}（作用域：${choice.capability.scope}）` : `作用域：${choice.capability.scope}`)
            : choice.capability?.decision === 'leave'
              ? (choice.description ? `${choice.description}（接管方：${choice.capability.handler}）` : `接管方：${choice.capability.handler}`)
              : (choice.description || label)
          return (
            <button
              key={choice.optionId}
              type="button"
              className={`btn${isPrimary ? ' primary' : isDanger ? ' danger' : ''}`}
              data-decision={choice.decision}
              data-option-id={choice.optionId}
              {...(choice.capability?.decision === 'always' ? { 'data-scope': choice.capability.scope } : {})}
              disabled={busy || expired || (!needsInput && !answerReady)}
              onClick={needsInput ? onOpenTask : () => submitChoice(choice)}
              title={title}
            >
              {isPrimary && <Check size={13} aria-hidden="true" />}
              {isDanger && <X size={13} aria-hidden="true" />}
              {needsInput ? '在主窗填写回答 ↗' : label}
            </button>
          )
        })}
        {busy && <span role="status">正在提交…</span>}
      </div>
    </div>
  )
}
