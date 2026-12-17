import { useEffect, useRef, useSyncExternalStore } from 'react'
import { AlertTriangle, Check, ChevronDown, ChevronUp, FileEdit, Lock, ShieldCheck, X } from 'lucide-react'
import type { BorrowGrant } from '../../../shared/borrow'
import { bridge } from '../api'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import {
  createBorrowConfirmFlow,
  IDLE_BORROW_CONFIRM_STATE,
  type BorrowConfirmFlowController
} from './borrow-confirm-flow'

function isLongPrompt(text: string): boolean {
  return text.length > 90 || text.includes('\n')
}

/**
 * 编外借调右上角悬浮人工审批条（BorrowConfirmBar）：
 * - 与 TriageBar、ConsultConfirmBar 同级挂入 .floating-confirm-stack 纵向堆叠；
 * - 绝不设倒计时自动放行，必须人工点击批准或拒绝；
 * - 醒目区分 readonly（只读不改文件）与 edit（隔离 worktree 可改代码）两档权限；
 * - 支持「仅本 Issue 生效（临时队员）」「批准并加为可咨询专员」「批准并加为名下队员」三档授权效力。
 */
export function BorrowConfirmBar() {
  const controllerRef = useRef<BorrowConfirmFlowController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createBorrowConfirmFlow({
      ports: {
        resolveApproval: (resolution) => bridge?.borrows?.resolveApproval(resolution)
      }
    })
  }
  const controller = controllerRef.current

  const state = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getState(),
    () => IDLE_BORROW_CONFIRM_STATE
  )

  useEffect(() => {
    const api = bridge?.borrows
    if (!api) return
    let alive = true
    const offReq = api.onApprovalRequest((batch) => {
      if (alive) controller.enqueueBatch(batch)
    })
    const offClosed = api.onApprovalClosed((batchId) => {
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

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => controller.rejectAll(),
    kind: 'popover',
    name: 'borrow-confirm-bar',
    autoFocus: false,
    closeOnOutside: false,
    restoreFocus: false
  })

  if (!active) return null

  const { batch, checkedIds, grants, expandedIds } = active
  const multi = batch.items.length > 1
  const checkedSet = new Set(checkedIds)
  const expandedSet = new Set(expandedIds)
  const checkedCount = checkedIds.length
  const hasEdit = batch.items.some((item) => item.mode === 'edit')
  const checkedHasEdit = batch.items.some((item) => checkedSet.has(item.itemId) && item.mode === 'edit')
  const singleTarget = batch.items[0]?.targetName ?? '编外成员'

  return (
    <div
      ref={layerRef}
      className={`borrow-confirm-bar${hasEdit ? ' has-edit' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label="编外借调人工审批"
    >
      <div className="bc-body">
        <div className="bc-head">
          <div className="bc-title-wrap">
            <span className="bc-icon" aria-hidden="true">
              {hasEdit ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />}
            </span>
            <span
              className="bc-title"
              title={`${batch.sourceAgentName} 申请借调${multi ? ` ${batch.items.length} 位编外成员` : ` ${singleTarget}`}`}
            >
              {batch.sourceAgentName} 申请借调{multi ? ` ${batch.items.length} 位编外成员` : ` ${singleTarget}`}
            </span>
            {state.queuedCount > 0 && (
              <span className="bc-queue-badge" title={`还有 ${state.queuedCount} 批借调申请排队等待审批`}>
                +{state.queuedCount}
              </span>
            )}
          </div>
          <div className="bc-meta">
            <span className="bc-manual-pill">
              {hasEdit ? '含改代码权限' : '需人工审批'}
            </span>
            <button
              type="button"
              className="bc-close"
              title="拒绝本次借调（Esc）"
              aria-label="拒绝本次借调"
              onClick={() => controller.rejectAll()}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        {batch.parentTaskTitle && (
          <div className="bc-task-source" title={`来源任务：${batch.parentTaskTitle}`}>
            来源任务：{batch.parentTaskTitle}
          </div>
        )}

        <div className="bc-item-list">
          {batch.items.map((item) => {
            const checked = checkedSet.has(item.itemId)
            const expanded = expandedSet.has(item.itemId)
            const canExpand = isLongPrompt(item.prompt)
            const isEdit = item.mode === 'edit'
            const initial = (item.targetName || '?').trim().slice(0, 1).toUpperCase()
            const modelLabel = item.targetModel ? `${item.targetBackend} / ${item.targetModel}` : item.targetBackend
            const currentGrant: BorrowGrant = grants[item.itemId] ?? 'once'
            const ownerText = item.currentOwners && item.currentOwners.length > 0
              ? `编外成员 · 归属 ${item.currentOwners.join(' / ')}`
              : `编外成员 · 未分配给 ${batch.sourceAgentName}`
            return (
              <div
                key={item.itemId}
                className={`bc-item${isEdit ? ' is-edit' : ''}${checked ? '' : ' is-unchecked'}`}
                data-borrow-mode={item.mode}
              >
                <div className="bc-item-top">
                  {multi && (
                    <input
                      type="checkbox"
                      className="bc-item-check"
                      checked={checked}
                      aria-label={`批准借调 ${item.targetName}`}
                      onChange={() => controller.toggleItem(item.itemId)}
                    />
                  )}
                  <span
                    className="bc-avatar"
                    style={{ background: item.targetColor || 'var(--accent)' }}
                    aria-hidden="true"
                  >
                    {initial}
                  </span>
                  <strong className="bc-item-name">{item.targetName}</strong>
                  <span className="bc-item-model">{modelLabel}</span>
                  <span className={`bc-mode-badge ${isEdit ? 'is-edit' : 'is-readonly'}`}>
                    {isEdit ? (
                      <>
                        <FileEdit size={11} aria-hidden="true" />
                        <span>可改代码 · 隔离 worktree</span>
                      </>
                    ) : (
                      <>
                        <Lock size={11} aria-hidden="true" />
                        <span>只读 · 不改文件</span>
                      </>
                    )}
                  </span>
                </div>

                <div className="bc-item-meta">
                  <span className="bc-owner-tag">{ownerText}</span>
                  {item.upgradeFromReadonly && (
                    <span className="bc-upgrade-tag">权限升级 · 原为本 Issue 只读临时队员</span>
                  )}
                  {item.sparse && (
                    <span className="bc-sparse-tag" title={`稀疏检出目录：${item.sparse}`}>
                      sparse: {item.sparse}
                    </span>
                  )}
                  {item.reason && (
                    <span className="bc-item-reason" title={item.reason}>原因：{item.reason}</span>
                  )}
                </div>

                <p className={`bc-item-prompt${expanded ? ' is-expanded' : ''}`}>
                  {item.prompt}
                </p>

                {canExpand && (
                  <button
                    type="button"
                    className="bc-expand-btn"
                    aria-expanded={expanded}
                    onClick={() => controller.toggleExpand(item.itemId)}
                  >
                    {expanded ? (
                      <>收起指令 <ChevronUp size={11} aria-hidden="true" /></>
                    ) : (
                      <>展开完整指令 <ChevronDown size={11} aria-hidden="true" /></>
                    )}
                  </button>
                )}

                <div className="bc-grant-row">
                  <label className="bc-grant-label" htmlFor={`borrow-grant-${item.itemId}`}>
                    批准后权限效力
                  </label>
                  <select
                    id={`borrow-grant-${item.itemId}`}
                    className="bc-grant-select"
                    disabled={!checked}
                    value={currentGrant}
                    onChange={(e) => controller.setGrant(item.itemId, e.target.value as BorrowGrant)}
                  >
                    <option value="once">
                      {isEdit ? '仅本 Issue 生效（临时队员 · 本 Issue 内免再审批）' : '仅本 Issue 生效（临时只读队员 · 本 Issue 内免再审批）'}
                    </option>
                    {!isEdit && !item.alreadyConsultant && (
                      <option value="add_consultant">批准并加为「可咨询专员」</option>
                    )}
                    <option value="add_subordinate">批准并正式加为「名下队员」</option>
                  </select>
                </div>
              </div>
            )
          })}
        </div>

        <div className="bc-foot">
          <span className="bc-hint">
            {checkedHasEdit
              ? '绝不自动放行；批准后本 Issue 内均为临时队员，改代码将在隔离 worktree 执行并纳入审核'
              : '绝不自动放行；批准后本 Issue 内（含阶段接力）均为临时队员，无需重复审批'}
          </span>
          <div className="bc-actions">
            <button
              type="button"
              className="bc-btn danger"
              onClick={() => controller.rejectAll()}
            >
              {multi ? '全部拒绝' : '拒绝'}
            </button>
            <button
              type="button"
              className="bc-btn primary"
              disabled={checkedCount === 0}
              onClick={() => controller.submitApproval()}
            >
              <Check size={12} aria-hidden="true" />
              <span>
                {multi
                  ? `确认审批 (${checkedCount})`
                  : checkedHasEdit
                    ? '批准改代码借调'
                    : '批准借调'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
