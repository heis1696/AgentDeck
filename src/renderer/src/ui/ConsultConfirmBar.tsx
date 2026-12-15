import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, ChevronDown, ChevronUp, MessageSquare, X } from 'lucide-react'
import { bridge } from '../api'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import {
  createConsultConfirmFlow,
  IDLE_CONSULT_CONFIRM_STATE,
  type ConsultConfirmFlowController
} from './consult-confirm-flow'

function isLongPrompt(text: string): boolean {
  return text.length > 90 || text.includes('\n')
}

/**
 * 新版专项咨询（Consult 2.0）右上角悬浮倒计时确认条（非模态，与 TriageBar 同级纵向栈排）：
 * - 发起前零偷跑：倒计时归零前不启动目标专员子单；
 * - 鼠标悬停即暂停本地倒计时，并同步向主进程发送 pauseConfirm 续期保底超时；
 * - 同回合多专员自动合并为单张批次卡，支持独立勾选放行或跳过；
 * - 严格引用 tokens.css 令牌，零硬编码色值与裸 px 字号。
 */
export function ConsultConfirmBar() {
  const controllerRef = useRef<ConsultConfirmFlowController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createConsultConfirmFlow({
      ports: {
        resolveConfirm: (resolution) => bridge?.consults?.resolveConfirm(resolution),
        pauseConfirm: (batchId, paused) => bridge?.consults?.pauseConfirm(batchId, paused)
      }
    })
  }
  const controller = controllerRef.current

  const state = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getState(),
    () => IDLE_CONSULT_CONFIRM_STATE
  )

  const [tickNow, setTickNow] = useState(() => Date.now())

  useEffect(() => {
    const api = bridge?.consults
    if (!api) return
    let alive = true
    const offReq = api.onConfirmRequest((batch) => {
      if (alive) controller.enqueueBatch(batch)
    })
    const offClosed = api.onConfirmClosed((batchId) => {
      if (alive) controller.closeBatch(batchId)
    })
    void api.listPending().then((pending) => {
      if (alive && Array.isArray(pending) && pending.length) {
        controller.syncPending(pending)
      }
    }).catch(() => {})
    return () => {
      alive = false
      offReq()
      offClosed()
      controller.reset()
    }
  }, [controller])

  const active = state.active
  const open = active !== null
  const counting = Boolean(active && !active.hovered && active.deadlineAt !== null)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => controller.rejectAll(),
    kind: 'popover',
    name: 'consult-confirm-bar',
    autoFocus: false,
    closeOnOutside: false,
    restoreFocus: false
  })

  useEffect(() => {
    if (!counting) return
    setTickNow(Date.now())
    const id = window.setInterval(() => setTickNow(Date.now()), 80)
    return () => window.clearInterval(id)
  }, [counting, active?.deadlineAt, active?.batch.batchId])

  if (!active) return null

  const { batch, checkedIds, expandedIds, durationMs, hovered, deadlineAt } = active
  const remainingMs = deadlineAt !== null ? Math.max(0, deadlineAt - tickNow) : active.remainingMs
  const progressRatio = durationMs > 0 ? Math.max(0, Math.min(1, remainingMs / durationMs)) : 0
  const secondsText = `${(remainingMs / 1000).toFixed(1)}s`
  const multi = batch.items.length > 1
  const checkedSet = new Set(checkedIds)
  const expandedSet = new Set(expandedIds)
  const checkedCount = checkedIds.length
  const singleTarget = batch.items[0]?.targetName ?? '专员'

  return (
    <div
      ref={layerRef}
      className={`consult-confirm-bar${hovered ? ' is-paused' : ''}`}
      role="status"
      aria-live="polite"
      aria-label="专项咨询确认条"
      onMouseEnter={() => controller.setHovered(true)}
      onMouseLeave={() => controller.setHovered(false)}
    >
      <div className="cc-body">
        <div className="cc-head">
          <div className="cc-title-wrap">
            <span className="cc-icon" aria-hidden="true">
              <MessageSquare size={13} />
            </span>
            <span className="cc-title" title={`${batch.sourceAgentName} 请求咨询${multi ? ` ${batch.items.length} 位专员` : ` ${singleTarget}`}`}>
              {batch.sourceAgentName} 请求咨询{multi ? ` ${batch.items.length} 位专员` : ` ${singleTarget}`}
            </span>
            {state.queuedCount > 0 && (
              <span className="cc-queue-badge" title={`还有 ${state.queuedCount} 批咨询请求排队等待确认`}>
                +{state.queuedCount}
              </span>
            )}
          </div>
          <div className="cc-meta">
            <span className={`cc-countdown${hovered ? ' is-paused' : ''}`}>
              {hovered ? '已暂停' : secondsText}
            </span>
            <button
              type="button"
              className="cc-close"
              title="跳过本次咨询（Esc）"
              aria-label="跳过本次咨询"
              onClick={() => controller.rejectAll()}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        {batch.parentTaskTitle && (
          <div className="cc-task-source" title={`来源任务：${batch.parentTaskTitle}`}>
            来源任务：{batch.parentTaskTitle}
          </div>
        )}

        <div className="cc-item-list">
          {batch.items.map((item) => {
            const checked = checkedSet.has(item.itemId)
            const expanded = expandedSet.has(item.itemId)
            const canExpand = isLongPrompt(item.prompt)
            const initial = (item.targetName || '?').trim().slice(0, 1).toUpperCase()
            const modelLabel = item.targetModel || item.targetBackend
            return (
              <div key={item.itemId} className={`cc-item${checked ? '' : ' is-unchecked'}`}>
                <div className="cc-item-top">
                  {multi && (
                    <input
                      type="checkbox"
                      className="cc-item-check"
                      checked={checked}
                      aria-label={`允许咨询 ${item.targetName}`}
                      onChange={() => controller.toggleItem(item.itemId)}
                    />
                  )}
                  <span
                    className="cc-avatar"
                    style={{ background: item.targetColor || 'var(--chat-proto-consult-accent)' }}
                    aria-hidden="true"
                  >
                    {initial}
                  </span>
                  <strong className="cc-item-name">{item.targetName}</strong>
                  <span className="cc-item-model">{modelLabel}</span>
                  {item.continueConsultId && (
                    <span className="cc-round-tag">第 {item.round} 轮续聊</span>
                  )}
                  {item.reason && (
                    <span className="cc-item-reason" title={item.reason}>· {item.reason}</span>
                  )}
                </div>
                <p className={`cc-item-prompt${expanded ? ' is-expanded' : ''}`}>
                  {item.prompt}
                </p>
                {canExpand && (
                  <button
                    type="button"
                    className="cc-expand-btn"
                    aria-expanded={expanded}
                    onClick={() => controller.toggleExpand(item.itemId)}
                  >
                    {expanded ? (
                      <>收起问题 <ChevronUp size={11} aria-hidden="true" /></>
                    ) : (
                      <>展开完整提问 <ChevronDown size={11} aria-hidden="true" /></>
                    )}
                  </button>
                )}
              </div>
            )
          })}
        </div>

        <div className="cc-foot">
          <span className="cc-hint">
            {hovered ? '悬停已暂停倒计时，移开自动继续' : '倒计时归零自动默许，悬停可暂停细看'}
          </span>
          <div className="cc-actions">
            <button
              type="button"
              className="cc-btn"
              onClick={() => controller.rejectAll()}
            >
              {multi ? '全部跳过' : '跳过'}
            </button>
            <button
              type="button"
              className="cc-btn primary"
              disabled={checkedCount === 0}
              onClick={() => controller.approveNow()}
            >
              <Check size={12} aria-hidden="true" />
              <span>立即允许{multi ? ` (${checkedCount})` : ''}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="cc-progress" aria-hidden="true">
        <div className="cc-progress-fill" style={{ transform: `scaleX(${progressRatio})` }} />
      </div>
    </div>
  )
}
