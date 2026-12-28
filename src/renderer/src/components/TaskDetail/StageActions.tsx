// 顶栏右半：主操作按钮、检查点弹窗入口、右侧抽屉触发器与更多菜单。
import type { RefObject } from 'react'
import { ArrowRightLeft, Copy, FileCode2, History, Info, Play, RotateCcw, SplitSquareHorizontal, Square, StickyNote, Zap } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { FamilyNote } from '../../../../shared/family'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import { isParkedQueued } from '../../labels'
import { ActionMenu, type ActionMenuItem } from '../task/ActionMenu'
import type { DrawerTab } from '../task/RightDrawer'

interface StageActionsProps {
  canTransferRoot: boolean
  setTransferOpen: (next: boolean) => void
  focusedNodeId: string
  activeCouncil: InnerCouncilRecord | null
  activeConsult: ConsultRecord | null
  activeMeeting: Meeting | null
  focusedTask: Task
  handleStartTask: (target: Task) => Promise<void>
  interruptBusy: boolean
  setInterruptOpen: (next: boolean) => void
  stopRootTask: () => Promise<void>
  handleRetryTask: (target: Task) => Promise<void>
  copyResultText: () => void
  canOpenCheckpoints: boolean
  checkpointsOpen: boolean
  checkpointsTriggerRef: RefObject<HTMLButtonElement>
  onOpenCheckpoints: () => void
  showRelayTab: boolean
  relayTriggerRef: RefObject<HTMLButtonElement>
  relayBadgeCount: number
  relayBadgeTone: 'err' | 'warn' | 'live' | null
  filesTriggerRef: RefObject<HTMLButtonElement>
  drawerTab: DrawerTab | null
  openDrawer: (next: DrawerTab) => void
  diffTotal: number
  splitTriggerRef: RefObject<HTMLButtonElement>
  dockCount: number
  propsTriggerRef: RefObject<HTMLButtonElement>
  notesTriggerRef: RefObject<HTMLButtonElement>
  familyNotes: FamilyNote[]
  moreActions: ActionMenuItem[]
}

export function StageActions({
  canTransferRoot, setTransferOpen, focusedNodeId, activeCouncil, activeConsult, activeMeeting, focusedTask, handleStartTask, interruptBusy, setInterruptOpen, stopRootTask, handleRetryTask, copyResultText, canOpenCheckpoints, checkpointsOpen, checkpointsTriggerRef, onOpenCheckpoints, showRelayTab, relayTriggerRef, relayBadgeCount, relayBadgeTone, filesTriggerRef, drawerTab, openDrawer, diffTotal, splitTriggerRef, dockCount, propsTriggerRef, notesTriggerRef, familyNotes, moreActions
}: StageActionsProps) {
  return (
    <div className="wb-stage-actions">
      {canTransferRoot && <button type="button" className="btn mini" onClick={() => setTransferOpen(true)}><ArrowRightLeft size={12} aria-hidden="true" /> 转接队长</button>}
      {focusedNodeId !== 'goal' && !activeCouncil && !activeConsult && !activeMeeting && (
        <>
          {isParkedQueued(focusedTask) && (
            <button type="button" className="btn mini primary" onClick={() => { void handleStartTask(focusedTask) }}>
              <Play size={12} aria-hidden="true" /> 启动执行
            </button>
          )}
          {focusedTask.status === 'running' && (
            <button type="button" className="btn mini danger" disabled={interruptBusy} onClick={() => focusedTask.parentTaskId ? setInterruptOpen(true) : void stopRootTask()}>
              <Square size={12} aria-hidden="true" /> {interruptBusy ? '停止中…' : '停止'}
            </button>
          )}
          {(focusedTask.status === 'failed' || focusedTask.status === 'cancelled') && (
            <button type="button" className="btn mini" onClick={() => { void handleRetryTask(focusedTask) }}>
              <RotateCcw size={12} aria-hidden="true" /> 重试
            </button>
          )}
          {focusedTask.result && (
            <button type="button" className="btn mini" onClick={copyResultText} title="复制最终结果与当前 Git 摘要">
              <Copy size={12} aria-hidden="true" /> 复制结果
            </button>
          )}
        </>
      )}

      {canOpenCheckpoints && (
        <button
          ref={checkpointsTriggerRef}
          type="button"
          className={`btn mini wb-cp-trigger${checkpointsOpen ? ' is-active' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={checkpointsOpen}
          aria-label="检查点"
          onClick={onOpenCheckpoints}
          title="检查点：按回合、阶段或队员预览与恢复"
        >
          <History size={13} aria-hidden="true" />
          <span className="wb-cp-trigger-label">检查点</span>
        </button>
      )}

      <div className="wb-drawer-triggers" role="toolbar" aria-label="右侧检视抽屉">
        <button
          ref={filesTriggerRef}
          type="button"
          aria-expanded={drawerTab === 'files'}
          aria-controls={drawerTab === 'files' ? 'wb-right-drawer' : undefined}
          aria-label={diffTotal > 0 ? `文件与改动（${diffTotal}）` : '文件与改动'}
          className={`btn mini wb-drawer-pill${drawerTab === 'files' ? ' is-active' : ''}`}
          onClick={() => openDrawer('files')}
          title="文件与改动 (Ctrl+1)"
        >
          <FileCode2 size={13} aria-hidden="true" />
          <span>文件</span>
          {diffTotal > 0 && <span className="wb-pill-badge">{diffTotal}</span>}
        </button>
        <button
          ref={splitTriggerRef}
          type="button"
          aria-expanded={drawerTab === 'split'}
          aria-controls={drawerTab === 'split' ? 'wb-right-drawer' : undefined}
          aria-label={dockCount > 0 ? `分屏对照（${dockCount}）` : '分屏对照'}
          className={`btn mini wb-drawer-pill${drawerTab === 'split' ? ' is-active' : ''}`}
          onClick={() => openDrawer('split')}
          title="分屏对照 (Ctrl+2)"
        >
          <SplitSquareHorizontal size={13} aria-hidden="true" />
          <span>分屏</span>
          {dockCount > 0 && <span className="wb-pill-badge">{dockCount}</span>}
        </button>
        {showRelayTab && (
          <button
            ref={relayTriggerRef}
            type="button"
            aria-expanded={drawerTab === 'relay'}
            aria-controls={drawerTab === 'relay' ? 'wb-right-drawer' : undefined}
            aria-label={relayBadgeCount > 0 ? `施工（${relayBadgeCount} 项待处理）` : '施工'}
            className={`btn mini wb-drawer-pill${drawerTab === 'relay' ? ' is-active' : ''}`}
            onClick={() => openDrawer('relay')}
            title="施工控制、资源、回执与审阅 (Ctrl+6)"
          >
            <Zap size={13} aria-hidden="true" />
            <span>施工</span>
            {relayBadgeCount > 0 ? (
              <span className={`wb-pill-badge${relayBadgeTone === 'err' ? ' is-err' : relayBadgeTone === 'warn' ? ' is-warn' : ''}`}>
                {relayBadgeCount}
              </span>
            ) : relayBadgeTone ? (
              <span className={`wb-pill-dot is-${relayBadgeTone}`} aria-hidden="true" />
            ) : null}
          </button>
        )}
        <button
          ref={propsTriggerRef}
          type="button"
          aria-expanded={drawerTab === 'props'}
          aria-controls={drawerTab === 'props' ? 'wb-right-drawer' : undefined}
          aria-label="属性与动态"
          className={`btn mini wb-drawer-pill${drawerTab === 'props' ? ' is-active' : ''}`}
          onClick={() => openDrawer('props')}
          title="属性与动态 (Ctrl+3)"
        >
          <Info size={13} aria-hidden="true" />
          <span>属性</span>
        </button>
        <button
          ref={notesTriggerRef}
          type="button"
          aria-expanded={drawerTab === 'notes'}
          aria-controls={drawerTab === 'notes' ? 'wb-right-drawer' : undefined}
          aria-label={familyNotes.length > 0 ? `家族临时备注（${familyNotes.length}）` : '家族临时备注'}
          className={`btn mini wb-drawer-pill${drawerTab === 'notes' ? ' is-active' : ''}`}
          onClick={() => openDrawer('notes')}
          title="家族临时备注 (Ctrl+5)"
        >
          <StickyNote size={13} aria-hidden="true" />
          <span>备注</span>
          {familyNotes.length > 0 && <span className="wb-pill-badge">{familyNotes.length}</span>}
        </button>
      </div>

      <ActionMenu items={moreActions} />
    </div>
  )
}
