import { memo, useState } from 'react'
import { Check, ChevronDown, ChevronRight, ChevronUp, ExternalLink, MessageSquare, PanelRight, Square } from 'lucide-react'
import type { ConsultRecord, ConsultRoundRecord, ConsultRoundStatus, ConsultStatus } from '../../../../shared/consult'
import { bridge, fmtDuration } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { ui } from '../../ui/interaction-center'
import { Markdown } from '../Markdown'

export interface ConsultCardProps {
  to: string
  reason?: string
  prompt: string
  consultId?: string
  continueConsultId?: string
  round?: number
  record?: ConsultRecord
  fallbackStatus?: string
  isSplitActive?: boolean
  onEnter?: () => void
  onSplit?: () => void
}

const QUESTION_CLAMP_CHARS = 220
const ANSWER_CLAMP_CHARS = 900
const ANSWER_CLAMP_LINES = 14

function isLongQuestion(text: string): boolean {
  return text.length > QUESTION_CLAMP_CHARS || text.split('\n').length > 3
}

function isLongAnswer(text: string): boolean {
  return text.length > ANSWER_CLAMP_CHARS || text.split('\n').length > ANSWER_CLAMP_LINES
}

function statusPillInfo(status: ConsultStatus | ConsultRoundStatus | string): {
  tone: 'pending' | 'running' | 'done' | 'rejected' | 'cancelled' | 'failed'
  label: string
} {
  switch (status) {
    case 'pending_confirm':
    case 'queued':
      return { tone: 'pending', label: '待确认' }
    case 'running':
      return { tone: 'running', label: '讨论中' }
    case 'done':
      return { tone: 'done', label: '已回复' }
    case 'rejected':
      return { tone: 'rejected', label: '已跳过' }
    case 'cancelled':
      return { tone: 'cancelled', label: '已中止' }
    case 'failed':
      return { tone: 'failed', label: '失败' }
    default:
      return { tone: 'pending', label: status }
  }
}

function excerptOf(text: string): string {
  const line = (text.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 72 ? `${line.slice(0, 72)}…` : line
}

function RoundBlock({
  round,
  targetName,
  onSplit
}: {
  round: ConsultRoundRecord
  targetName: string
  onSplit?: () => void
}) {
  const [questionExpanded, setQuestionExpanded] = useState(false)
  const [answerExpanded, setAnswerExpanded] = useState(false)

  const question = round.question.trim()
  const longQ = isLongQuestion(question)
  const answer = round.answer?.trim() ?? ''
  const longA = round.status === 'done' && isLongAnswer(answer)
  const roundDurationMs = round.startedAt && round.endedAt ? Math.max(0, round.endedAt - round.startedAt) : 0

  return (
    <div className={`consult-round-block status-${round.status}`}>
      <div className="consult-round-q">
        <span className="consult-qa-badge is-q">
          {round.round > 1 ? `Q${round.round} · 追问` : `Q${round.round}`}
        </span>
        <div className="consult-round-q-body">
          <div className={`consult-round-q-text${longQ && !questionExpanded ? ' is-clamped' : ''}`}>
            {question || '（无提问内容）'}
          </div>
          {longQ && (
            <button
              type="button"
              className="consult-text-toggle"
              aria-expanded={questionExpanded}
              onClick={() => setQuestionExpanded((v) => !v)}
            >
              {questionExpanded ? <>收起提问 <ChevronUp size={11} aria-hidden="true" /></> : <>展开完整提问 <ChevronDown size={11} aria-hidden="true" /></>}
            </button>
          )}
        </div>
      </div>

      <div className="consult-round-a">
        <div className="consult-round-a-head">
          <span className="consult-qa-badge is-a">A{round.round} · {targetName}</span>
          <span className="consult-round-a-meta">
            {round.round > 1 ? '复用原会话续聊' : '只读查码讨论'}
            {round.status === 'running' && (
              <> · <ElapsedTime startedAt={round.startedAt} running fallback="0s" /></>
            )}
            {round.status === 'done' && roundDurationMs > 0 && (
              <> · 耗时 {fmtDuration(roundDurationMs) || '<1s'}</>
            )}
          </span>
        </div>

        {round.status === 'done' ? (
          answer ? (
            <div className="consult-round-a-content">
              <div className={`consult-round-a-md${longA && !answerExpanded ? ' is-clamped' : ''}`}>
                <Markdown text={answer} parseProtocolTags={false} />
              </div>
              {longA && (
                <button
                  type="button"
                  className="consult-text-toggle"
                  aria-expanded={answerExpanded}
                  onClick={() => setAnswerExpanded((v) => !v)}
                >
                  {answerExpanded ? <>收起回复 <ChevronUp size={11} aria-hidden="true" /></> : <>展开完整回复 <ChevronDown size={11} aria-hidden="true" /></>}
                </button>
              )}
            </div>
          ) : (
            <div className="consult-round-note">（对方未返回文字意见）</div>
          )
        ) : round.status === 'running' ? (
          <div className="consult-round-live">
            <span className="consult-pulse-dot" aria-hidden="true" />
            <span>正在只读查阅工作区代码并撰写意见…</span>
            {onSplit && (
              <button type="button" className="consult-inline-link" onClick={onSplit}>
                分屏看实况
              </button>
            )}
          </div>
        ) : round.status === 'pending_confirm' ? (
          <div className="consult-round-note">等待右上角确认条放行（尚未启动目标专员，零 token 消耗）…</div>
        ) : round.status === 'rejected' ? (
          <div className="consult-round-note">已跳过本轮咨询，主任务将基于现有信息自行推进。</div>
        ) : round.status === 'cancelled' ? (
          <div className="consult-round-note">{round.error || '本次咨询已中止。'}</div>
        ) : (
          <div className="consult-round-error">{round.error || '本次咨询执行失败。'}</div>
        )}
      </div>
    </div>
  )
}

/**
 * 时间线升级版 1v1 专项咨询多轮问答卡（对齐视觉基准原型场景 4）：
 * - 按 action.consultId 绑定实时 ConsultRecord，直接内联渲染提问与专员 Markdown 答复；
 * - 同 consultId 跨回合续聊时默认按 action.round 精准聚焦对应轮次，避免重复堆叠，并支持一键展开全部轮次；
 * - 历史无 consultId 事件自动回落兼容静态卡片，不丢失旧记录。
 */
export const ConsultCard = memo(function ConsultCard({
  to,
  reason,
  prompt,
  continueConsultId,
  round,
  record,
  fallbackStatus,
  isSplitActive = false,
  onEnter,
  onSplit
}: ConsultCardProps) {
  const [cancelling, setCancelling] = useState(false)
  const [showAllRounds, setShowAllRounds] = useState(false)

  // 兼容旧历史事件（无 ConsultRecord）
  if (!record) {
    const body = prompt.trim()
    const excerpt = excerptOf(body)
    const st = fallbackStatus ? statusPillInfo(fallbackStatus) : null
    return (
      <div className="consult-card is-legacy">
        <div className="consult-card-head">
          <span className="consult-avatar" style={{ background: 'var(--chat-proto-consult-accent)' }} aria-hidden="true">
            {(to || '?').trim().slice(0, 1).toUpperCase()}
          </span>
          <span className="consult-tag">专项咨询</span>
          <strong className="consult-target-name">{to}</strong>
          {reason && <span className="consult-reason" title={reason}>· {reason}</span>}
          {st && <span className={`consult-status-pill is-${st.tone}`}>{st.label}</span>}
          {(onEnter || onSplit) && (
            <div className="consult-card-acts">
              {onEnter && (
                <button type="button" className="consult-act-btn" onClick={onEnter}>
                  <ExternalLink size={11} aria-hidden="true" /> 进入
                </button>
              )}
              {onSplit && (
                <button type="button" className={`consult-act-btn is-consult${isSplitActive ? ' is-active' : ''}`} onClick={onSplit}>
                  <PanelRight size={11} aria-hidden="true" /> {isSplitActive ? '右侧实况中' : '分屏'}
                </button>
              )}
            </div>
          )}
        </div>
        <details className="consult-legacy-details">
          <summary>
            <ChevronRight size={12} className="consult-legacy-caret" aria-hidden="true" />
            <span className="consult-legacy-label">咨询问题</span>
            {excerpt && <span className="consult-legacy-excerpt">{excerpt}</span>}
          </summary>
          <pre className="consult-legacy-pre">{body || '（无内容）'}</pre>
        </details>
      </div>
    )
  }

  const targetName = record.targetAgentName || to
  const totalRounds = record.rounds.length
  const matchedRound = round != null ? record.rounds.find((r) => r.round === round) : undefined
  const isFocusedSingleRound = Boolean(matchedRound && totalRounds > 1 && !showAllRounds)
  const visibleRounds = isFocusedSingleRound && matchedRound ? [matchedRound] : record.rounds
  const isLatestAction = round == null || round >= totalRounds

  const effectiveStatus: ConsultStatus | ConsultRoundStatus = isFocusedSingleRound && matchedRound
    ? matchedRound.status
    : record.status
  const pill = statusPillInfo(effectiveStatus)
  const isRejected = effectiveStatus === 'rejected'
  const isCancelled = effectiveStatus === 'cancelled'
  const isActiveRecord = record.status === 'running' || record.status === 'pending_confirm'
  const showStop = isActiveRecord && isLatestAction && Boolean(bridge?.consults?.cancel)
  const modelText = record.targetModel || record.targetBackend
  const effectiveReason = matchedRound?.reason || reason || record.reason
  const isContinue = Boolean(continueConsultId || (round != null && round > 1))

  const elapsedStart = isFocusedSingleRound && matchedRound ? matchedRound.startedAt : record.createdAt
  const elapsedEnd = isFocusedSingleRound && matchedRound ? matchedRound.endedAt : record.endedAt
  const elapsedRunning = effectiveStatus === 'running'

  const doCancel = async () => {
    if (cancelling || !bridge?.consults?.cancel) return
    setCancelling(true)
    try {
      const res = await bridge.consults.cancel(record.id)
      if (!res.ok) ui.toast.error(res.error ?? '停止咨询失败')
    } catch (err) {
      ui.toast.error(err instanceof Error ? err.message : '停止咨询失败')
    } finally {
      setCancelling(false)
    }
  }

  return (
    <article
      className={`consult-card status-${effectiveStatus}${isRejected ? ' is-rejected' : ''}${isCancelled ? ' is-cancelled' : ''}`}
      aria-label={`向 ${targetName} 的专项咨询`}
    >
      <header className="consult-card-head">
        <span
          className="consult-avatar"
          style={{ background: record.targetColor || 'var(--chat-proto-consult-accent)' }}
          aria-hidden="true"
        >
          {(targetName || '?').trim().slice(0, 1).toUpperCase()}
        </span>
        <span className={`consult-tag${isRejected || isCancelled ? ' is-muted' : ''}`}>
          <MessageSquare size={10} aria-hidden="true" />
          {isContinue ? '咨询续聊' : '专项咨询'}
        </span>
        <strong className="consult-target-name" title={targetName}>{targetName}</strong>
        <span className="consult-model-meta">{modelText} · 只读</span>
        {effectiveReason && (
          <span className="consult-reason" title={effectiveReason}>· {effectiveReason}</span>
        )}
        <span className={`consult-status-pill is-${pill.tone}`}>
          {effectiveStatus === 'running' && <span className="consult-pulse-dot" aria-hidden="true" />}
          {effectiveStatus === 'done' && <Check size={11} aria-hidden="true" />}
          <span>
            {pill.label}
            {effectiveStatus === 'done' && !isFocusedSingleRound && totalRounds > 1 ? ` · ${totalRounds} 轮` : ''}
            {isFocusedSingleRound && matchedRound ? ` · 第 ${matchedRound.round}/${totalRounds} 轮` : ''}
            {(effectiveStatus === 'running' || (effectiveStatus === 'done' && elapsedStart && elapsedEnd)) && (
              <> · <ElapsedTime startedAt={elapsedStart} endedAt={elapsedEnd} running={elapsedRunning} fallback="0s" /></>
            )}
          </span>
        </span>

        <div className="consult-card-acts">
          {showStop && (
            <button
              type="button"
              className="consult-act-btn is-danger"
              disabled={cancelling}
              onClick={() => void doCancel()}
              title="中止本次咨询（不停止主任务）"
            >
              <Square size={10} aria-hidden="true" />
              <span>{cancelling ? '停止中…' : '停止咨询'}</span>
            </button>
          )}
          {onEnter && !isRejected && (
            <button
              type="button"
              className="consult-act-btn"
              onClick={onEnter}
              title="在主舞台展开完整讨论纪要与实况"
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span>进入</span>
            </button>
          )}
          {onSplit && !isRejected && (
            <button
              type="button"
              className={`consult-act-btn is-consult${isSplitActive ? ' is-active' : ''}`}
              onClick={onSplit}
              title="在右侧分屏实时围观查码过程或对照纪要"
            >
              <PanelRight size={11} aria-hidden="true" />
              <span>{isSplitActive ? '右侧实况中' : '分屏'}</span>
            </button>
          )}
        </div>
      </header>

      {isRejected && totalRounds === 1 ? (
        <details className="consult-legacy-details">
          <summary>
            <ChevronRight size={12} className="consult-legacy-caret" aria-hidden="true" />
            <span className="consult-legacy-label">已跳过的提问</span>
            <span className="consult-legacy-excerpt">{excerptOf(visibleRounds[0]?.question || prompt)}</span>
          </summary>
          <pre className="consult-legacy-pre">{visibleRounds[0]?.question || prompt}</pre>
        </details>
      ) : (
        <div className="consult-rounds">
          {matchedRound && totalRounds > 1 && (
            <div className="consult-rounds-bar">
              <span className="consult-rounds-hint">
                {showAllRounds ? `正在展示全部 ${totalRounds} 轮讨论` : `当前聚焦第 ${matchedRound.round} 轮（共 ${totalRounds} 轮）`}
              </span>
              <button
                type="button"
                className="consult-text-toggle"
                onClick={() => setShowAllRounds((v) => !v)}
              >
                {showAllRounds ? `仅看第 ${matchedRound.round} 轮` : `展开全部 ${totalRounds} 轮`}
              </button>
            </div>
          )}
          {visibleRounds.map((entry) => (
            <RoundBlock key={entry.round} round={entry} targetName={targetName} onSplit={onSplit} />
          ))}
        </div>
      )}
    </article>
  )
})
