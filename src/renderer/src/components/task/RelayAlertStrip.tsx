import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, PauseCircle, ShieldAlert } from 'lucide-react'
import { relayCommand } from '../../api'
import { ui } from '../../ui/interaction-center'
import { newRelayCommandId, type RelayLiveSignals, type RelayUrgentKind } from './relayLiveModel'
import './relay-live.css'

export type RelayAlertTargetSection = 'actions' | 'messages' | 'controls'

export interface RelayAlertStripProps {
  signals: RelayLiveSignals
  onOpenRelayDrawer: (section?: RelayAlertTargetSection) => void
  onRefreshEvents: () => Promise<unknown> | void
}

function targetSectionFor(kind: RelayUrgentKind | null): RelayAlertTargetSection {
  switch (kind) {
    case 'verify':
      return 'actions'
    case 'blocker':
    case 'pending_delivery':
      return 'messages'
    case 'paused':
    case 'guard_pause':
    case 'guard_correct':
    default:
      return 'controls'
  }
}

function actionLabelFor(kind: RelayUrgentKind | null): string {
  switch (kind) {
    case 'verify':
      return '前往核实'
    case 'blocker':
      return '查看上报'
    case 'pending_delivery':
      return '查看回执'
    case 'guard_pause':
    case 'guard_correct':
    default:
      return '打开施工面板'
  }
}

function renderAlertIcon(kind: RelayUrgentKind | null) {
  if (kind === 'paused') return <PauseCircle size={13} className="wb-relay-alert-icon" aria-hidden="true" />
  if (kind === 'guard_pause' || kind === 'guard_correct') {
    return <ShieldAlert size={13} className="wb-relay-alert-icon" aria-hidden="true" />
  }
  return <AlertTriangle size={13} className="wb-relay-alert-icon" aria-hidden="true" />
}

/**
 * 紧急单行施工提示条：仅在存在待处置紧急信号（且施工抽屉未开启）时渲染，平时 0px 占高。
 */
export function RelayAlertStrip({
  signals,
  onOpenRelayDrawer,
  onRefreshEvents
}: RelayAlertStripProps) {
  const [resuming, setResuming] = useState(false)
  const resumeBusyRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const handleResume = useCallback(async () => {
    if (resumeBusyRef.current) return
    resumeBusyRef.current = true
    setResuming(true)
    try {
      const res = await relayCommand({
        ...signals.topTarget,
        id: newRelayCommandId(),
        requirementVersion: signals.requirementVersion,
        action: 'resume'
      })
      if (!res.ok) {
        ui.toast.error(`施工控制指令未受理：${res.error ?? '当前环境暂不支持，请重启应用加载新版组件'}`)
        return
      }
      if (res.warning) ui.toast.info(res.warning)
      ui.toast.success('已请求恢复施工，恢复前将复核现场与最新要求')
      void onRefreshEvents()
    } catch (error) {
      ui.toast.error(`施工控制指令失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      resumeBusyRef.current = false
      if (mountedRef.current) setResuming(false)
    }
  }, [onRefreshEvents, signals.requirementVersion, signals.topTarget])

  if (!signals.urgentTone || !signals.urgentSummary) return null

  const targetSection = targetSectionFor(signals.urgentKind)

  return (
    <div className={`wb-relay-alert-strip is-${signals.urgentTone}`} role="alert">
      <div className="wb-relay-alert-inner">
        {renderAlertIcon(signals.urgentKind)}
        <span className="wb-relay-alert-text" title={signals.urgentSummary}>
          {signals.urgentSummary}
        </span>
        <div className="wb-relay-alert-actions">
          {signals.urgentKind === 'paused' && signals.controlLive ? (
            <>
              <button
                type="button"
                className="wb-relay-alert-btn"
                disabled={resuming}
                onClick={() => { void handleResume() }}
              >
                恢复施工
              </button>
              <button
                type="button"
                className="wb-relay-alert-btn"
                onClick={() => onOpenRelayDrawer(targetSection)}
              >
                打开施工
              </button>
            </>
          ) : (
            <button
              type="button"
              className="wb-relay-alert-btn"
              onClick={() => onOpenRelayDrawer(targetSection)}
            >
              {actionLabelFor(signals.urgentKind)}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
