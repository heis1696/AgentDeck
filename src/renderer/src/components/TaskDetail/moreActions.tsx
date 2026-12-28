// 顶栏「更多」菜单项。
import { ArrowRightLeft, Copy, FolderOpen, GitFork, MessagesSquare, Target, Trash2 } from 'lucide-react'
import type { Goal, Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'
import { previewDirectory } from '../../ui/openWorkspacePreview'
import type { ActionMenuItem } from '../task/ActionMenu'

interface MoreActionsOptions {
  canTransferRoot: boolean
  activeGoal: Goal | null
  rootTask: Task
  rootId: string
  focusedTask: Task
  setForkOpen: (next: boolean) => void
  setTransferOpen: (next: boolean) => void
  setGoalCreateOpen: (next: boolean) => void
  setMeetingOpen: (next: boolean) => void
  handleFocusNode: (nodeId: string) => void
  copyPrText: () => void
  onSelect: (id: string) => void
}

export function buildMoreActions({
  canTransferRoot, activeGoal, rootTask, rootId, focusedTask, setForkOpen, setTransferOpen,
  setGoalCreateOpen, setMeetingOpen, handleFocusNode, copyPrText, onSelect
}: MoreActionsOptions) {
  const moreActions: ActionMenuItem[] = [
    {
      key: 'fork',
      label: 'Fork 新 Issue…',
      icon: <GitFork size={13} aria-hidden="true" />,
      hint: '横向派生',
      run: () => setForkOpen(true)
    },
    ...(canTransferRoot ? [{ key: 'transfer', label: '转接指定队长…', icon: <ArrowRightLeft size={13} aria-hidden="true" />, hint: '换队长续跑', run: () => setTransferOpen(true) }] : []),
    {
      key: 'goal',
      label: activeGoal ? '查看目标模式' : '开启目标模式…',
      icon: <Target size={13} aria-hidden="true" />,
      hint: '/goal',
      run: () => (activeGoal ? handleFocusNode('goal') : setGoalCreateOpen(true))
    },
    {
      key: 'meeting',
      label: '召集团队会议…',
      icon: <MessagesSquare size={13} aria-hidden="true" />,
      hint: '/meeting',
      run: () => setMeetingOpen(true)
    },
    {
      key: 'pr',
      label: '复制 PR 说明',
      icon: <Copy size={13} aria-hidden="true" />,
      run: copyPrText
    },
    {
      key: 'copy-prompt',
      label: '复制任务提示词',
      icon: <Copy size={13} aria-hidden="true" />,
      run: () => {
        void navigator.clipboard?.writeText(focusedTask.prompt || '')
        ui.toast.success('已复制提示词')
      }
    },
    {
      key: 'duplicate',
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
      label: '在文件管理器打开目录',
      icon: <FolderOpen size={13} aria-hidden="true" />,
      run: () => { void bridge.openPath(previewDirectory(focusedTask) || rootTask.workdir) }
    }] : []),
    {
      key: 'delete',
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
