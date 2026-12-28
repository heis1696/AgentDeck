import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { X, Zap } from 'lucide-react'
import { relayCommand } from '../../api'
import { useTaskScopedState } from '../../hooks/taskDrafts'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { newRelayCommandId, type RelayLiveSignals } from './relayLiveModel'
import './relay-live.css'

export interface RelayQuickGuidePopoverProps {
  rootId: string
  signals: RelayLiveSignals
  open: boolean
  onClose: () => void
  restoreFocusRef?: RefObject<HTMLElement | null>
  /** 由宿主（如 RunRail 的 .wb-run-rail-host）统一管理交互层时传 true，避免重复注册和外点竞争 */
  managedLayer?: boolean
  onRefreshEvents: () => Promise<unknown> | void
}

/**
 * 运行檐锚定的悬浮「追加指导」浮层：覆盖聊天区零推挤，复用与抽屉面板同口径的安全寻址与草稿保护。
 */
export function RelayQuickGuidePopover({
  rootId,
  signals,
  open,
  onClose,
  restoreFocusRef,
  managedLayer = false,
  onRefreshEvents
}: RelayQuickGuidePopoverProps) {
  const { running, queued, latest, topTarget, requirementVersion, guideAddress, guideTargets } = signals
  const active = open && guideTargets.length > 0

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: active && !managedLayer,
    onClose,
    kind: 'popover',
    name: 'relay-quick-guide',
    closeOnOutside: true,
    restoreFocusRef,
    autoFocus: false
  })

  const [opBusy, setOpBusy] = useState(false)
  const opBusyRef = useRef(false)
  const mountedRef = useRef(true)
  const sessionRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionRef.current += 1
    }
  }, [])
  useEffect(() => {
    sessionRef.current += 1
  }, [rootId, guideAddress])
  const [guideDraft, setGuideDraft] = useTaskScopedState(rootId, '')
  const [draftAddress, setDraftAddress] = useTaskScopedState(rootId, '')
  const [targetOverrides, setTargetOverrides] = useTaskScopedState<Record<string, boolean>>(guideAddress, {})

  const selectedTargets = useMemo(
    () => guideTargets.filter((target) => targetOverrides[target.taskId] ?? true),
    [guideTargets, targetOverrides]
  )

  const draft = guideDraft.trim()
  const needsConfirmation = Boolean(draft && draftAddress !== guideAddress)
  const guideGate = running && latest && !needsConfirmation
    ? { ok: true, reason: '' }
    : {
        ok: false,
        reason: needsConfirmation
          ? '请重新确认对象和草稿'
          : queued
            ? '任务尚未开始执行，请等待运行或改用下方排队发送'
            : '当前没有进行中的施工'
      }

  const handleGuideNow = useCallback(async () => {
    if (opBusyRef.current) return
    if (!draft || !guideGate.ok || selectedTargets.length === 0) return
    const reqSession = sessionRef.current
    opBusyRef.current = true
    setOpBusy(true)
    try {
      const res = await relayCommand({
        ...topTarget,
        id: newRelayCommandId(),
        requirementVersion,
        action: 'guide',
        content: draft,
        targets: selectedTargets.map((target) => ({
          taskId: target.taskId,
          runId: target.runId,
          requestSpanId: target.requestSpanId
        }))
      })
      if (!res.ok) {
        ui.toast.error(`施工控制指令未受理：${res.error ?? '当前环境暂不支持，请重启应用加载新版组件'}`)
        return
      }
      if (res.warning) ui.toast.info(res.warning)
      ui.toast.info('指导已受理，将在安全执行点送达')
      void onRefreshEvents()
      // 仅在仍处于发起本次提交的同一任务/运行会话时清空草稿并关闭浮层，避免异步回返误关切换后的任务浮层
      if (mountedRef.current && sessionRef.current === reqSession) {
        setGuideDraft('')
        onClose()
      }
    } catch (error) {
      ui.toast.error(`施工控制指令失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      opBusyRef.current = false
      if (mountedRef.current) setOpBusy(false)
    }
  }, [
    draft,
    guideGate.ok,
    onClose,
    onRefreshEvents,
    requirementVersion,
    selectedTargets,
    setGuideDraft,
    topTarget
  ])

  if (!active) return null

  return (
    <div
      ref={layerRef}
      className="wb-quick-guide-popover"
      role="dialog"
      aria-label="追加指导"
    >
      <div className="wb-quick-guide-head">
        <b>追加指导（安全执行点送达）</b>
        <button
          type="button"
          className="wb-quick-guide-close"
          aria-label="关闭追加指导"
          title="关闭（Esc）"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className="wb-quick-guide-targets" role="group" aria-label="选择指导对象">
        {guideTargets.map((target) => (
          <label key={target.taskId} className="wb-quick-guide-target">
            <input
              type="checkbox"
              checked={targetOverrides[target.taskId] ?? true}
              disabled={opBusy}
              onChange={(event) => {
                const checked = event.currentTarget.checked
                setTargetOverrides((current) => ({ ...current, [target.taskId]: checked }))
              }}
            />
            <span>{target.label}</span>
          </label>
        ))}
        <small className="wb-quick-guide-targets-hint">仅当前运行中的目标可选</small>
      </div>

      <textarea
        className="wb-quick-guide-textarea"
        aria-label="追加要求"
        placeholder="向所选目标追加要求…（Ctrl+Enter 立即指导）"
        rows={3}
        value={guideDraft}
        disabled={opBusy}
        onChange={(event) => {
          setGuideDraft(event.currentTarget.value)
          setDraftAddress(guideAddress)
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === 'Enter') {
            event.preventDefault()
            void handleGuideNow()
          }
        }}
      />

      {needsConfirmation && (
        <button
          type="button"
          className="relay-live-btn"
          onClick={() => setDraftAddress(guideAddress)}
        >
          运行或需求已变化，确认当前对象和草稿
        </button>
      )}

      <div className="wb-quick-guide-foot">
        <small className="wb-quick-guide-hint">
          下方「完成后发送」和「停止并发送」仅发给队长。
        </small>
        <button
          type="button"
          className="relay-live-btn is-primary"
          disabled={opBusy || !draft || !guideGate.ok || selectedTargets.length === 0}
          title={!guideGate.ok
            ? guideGate.reason
            : selectedTargets.length === 0 ? '请至少选择一位指导对象' : '在后端支持的安全执行点送达所选目标'}
          onClick={() => { void handleGuideNow() }}
        >
          <Zap size={12} aria-hidden="true" /> 立即指导
        </button>
      </div>
    </div>
  )
}
