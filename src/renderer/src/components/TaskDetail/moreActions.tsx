// 顶栏「更多」菜单项。
import { ArrowRightLeft, Copy, Files, FolderOpen, GitFork, History, MessagesSquare, RotateCcw, Target, Trash2 } from 'lucide-react'
import type { Goal, Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'
import { previewDirectory } from '../../ui/openWorkspacePreview'
import type { ActionMenuItem } from '../task/ActionMenu'
import type { RelayReviewView } from '../task/RelayReview'

interface MoreActionsOptions {
  canTransferRoot: boolean
  copyResultText?: () => void
  /** 主动作不是「复制结果」但存在结果时置 true */
  showCopyResult?: boolean
  activeGoal: Goal | null
  rootTask: Task
  rootId: string
  focusedTask: Task
  canOpenCheckpoints?: boolean
  onOpenCheckpoints?: () => void
  hasRelayReview?: boolean
  onOpenRelayReview?: (view: RelayReviewView) => void
  conclusionDismissed?: boolean
  onRestoreConclusion?: () => void
  setForkOpen: (next: boolean) => void
  setTransferOpen: (next: boolean) => void
  setGoalCreateOpen: (next: boolean) => void
  setMeetingOpen: (next: boolean) => void
  handleFocusNode: (nodeId: string) => void
  copyPrText: () => void
  onSelect: (id: string) => void
}

export function buildMoreActions({
  canTransferRoot, activeGoal, rootTask, rootId, focusedTask,
  canOpenCheckpoints, onOpenCheckpoints, hasRelayReview, onOpenRelayReview,
  conclusionDismissed, onRestoreConclusion,
  setForkOpen, setTransferOpen, setGoalCreateOpen, setMeetingOpen, handleFocusNode, copyPrText, onSelect,
  copyResultText, showCopyResult
}: MoreActionsOptions) {
  const moreActions: ActionMenuItem[] = [
    ...(canOpenCheckpoints && onOpenCheckpoints ? [{
      key: 'checkpoints',
      group: '执行与恢复',
      label: '检查点…',
      icon: <History size={13} aria-hidden="true" />,
      hint: '回退 / 分叉',
      run: onOpenCheckpoints
    }] : []),
    ...(canTransferRoot ? [{ key: 'transfer', group: '执行与恢复', label: '转接指定队长…', icon: <ArrowRightLeft size={13} aria-hidden="true" />, hint: '换队长续跑', run: () => setTransferOpen(true) }] : []),
    ...(hasRelayReview && onOpenRelayReview ? [
      {
        key: 'relay-artifacts',
        group: '执行与恢复',
        label: '阶段成果…',
        icon: <Files size={13} aria-hidden="true" />,
        run: () => onOpenRelayReview('阶段成果')
      },
      {
        key: 'relay-discussion',
        group: '执行与恢复',
        label: '旁路提问…',
        icon: <MessagesSquare size={13} aria-hidden="true" />,
        run: () => onOpenRelayReview('旁路提问')
      }
    ] : []),
    ...(conclusionDismissed && onRestoreConclusion ? [{
      key: 'restore-conclusion',
      group: '执行与恢复',
      label: '显示收官汇报',
      icon: <RotateCcw size={13} aria-hidden="true" />,
      run: onRestoreConclusion
    }] : []),
    {
      key: 'fork',
      group: '协作扩展',
      label: 'Fork 新 Issue…',
      icon: <GitFork size={13} aria-hidden="true" />,
      hint: '横向派生',
      run: () => setForkOpen(true)
    },
    {
      key: 'goal',
      group: '协作扩展',
      label: activeGoal ? '查看目标模式' : '开启目标模式…',
      icon: <Target size={13} aria-hidden="true" />,
      hint: '/goal',
      run: () => (activeGoal ? handleFocusNode('goal') : setGoalCreateOpen(true))
    },
    {
      key: 'meeting',
      group: '协作扩展',
      label: '召集团队会议…',
      icon: <MessagesSquare size={13} aria-hidden="true" />,
      hint: '/meeting',
      run: () => setMeetingOpen(true)
    },
    ...(showCopyResult && copyResultText ? [{
      key: 'copy-result',
      group: '复制与打开',
      label: '复制最终结果',
      icon: <Copy size={13} aria-hidden="true" />,
      run: copyResultText
    }] : []),
    {
      key: 'pr',
      group: '复制与打开',
      label: '复制 PR 说明',
      icon: <Copy size={13} aria-hidden="true" />,
      run: copyPrText
    },
    {
      key: 'copy-prompt',
      group: '复制与打开',
      label: '复制任务提示词',
      icon: <Copy size={13} aria-hidden="true" />,
      run: () => {
        void navigator.clipboard?.writeText(focusedTask.prompt || '')
        ui.toast.success('已复制提示词')
      }
    },
    {
      key: 'duplicate',
      group: '复制与打开',
      label: '复制为新任务',
      icon: <Copy size={13} aria-hidden="true" />,
      run: async () => {
        const created = await taskService.duplicate(rootTask)
        if (created?.id) {
          ui.toast.success('已复制为新任务')
          onSelect(created.id)
        } else {
          ui.toast.error('复制失败')
        }
      }
    },
    ...((previewDirectory(focusedTask) || rootTask.workdir) ? [{
      key: 'open-workdir',
      group: '复制与打开',
      label: '在文件管理器打开目录',
      icon: <FolderOpen size={13} aria-hidden="true" />,
      run: () => { void bridge.openPath(previewDirectory(focusedTask) || rootTask.workdir) }
    }] : []),
    {
      key: 'delete',
      group: '危险操作',
      label: '删除此 Issue',
      icon: <Trash2 size={13} aria-hidden="true" />,
      danger: true,
      run: async () => {
        // 普通 Issue 开过的会随最后一个任务一起删：删之前说清楚
        const met = await bridge.meetings.list().then((list) => list.some((meeting) => meeting.ownsIssue === false && meeting.issueId === rootTask.issueId)).catch(() => false)
        const yes = await ui.confirm({
          title: `删除任务「${rootTask.title}」？`,
          body: met
            ? '会删除任务及其历史记录，此操作不可撤销。这个 Issue 开过会：删掉它最后一个任务时，会议记录和共用文档会一起删除，需要保留请先打开会议导出。'
            : '会删除任务及其历史记录，此操作不可撤销。',
          danger: true,
          confirmText: '确认删除'
        })
        if (!yes) return
        const res = await taskService.delete(rootId)
        if (res.ok) ui.toast.success('任务已删除')
        else ui.toast.error(`删除失败：${res.error ?? '未知错误'}`)
      }
    }
  ]

  return moreActions
}
