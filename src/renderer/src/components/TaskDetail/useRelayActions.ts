// 链尾收官横幅与待审查提醒的动作（共用一把防连点锁），含从上下文预警发起接力。
import { useCallback, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { RELAY_CHECK_REMAINING_PROMPT } from '../../../../shared/family'
import { bridge } from '../../api'
import type { useIssueDetails } from '../../hooks/useIssueDetails'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

interface RelayActionsOptions {
  rootTask: Task
  rootId: string
  issueId: string
  updateWorkflow: ReturnType<typeof useIssueDetails>['updateWorkflow']
  refreshIssue: ReturnType<typeof useIssueDetails>['refreshIssue']
  refreshEvents: () => void
  onSentFollowUp: () => void
}

export function useRelayActions({
  rootTask, rootId, issueId, updateWorkflow, refreshIssue, refreshEvents, onSentFollowUp
}: RelayActionsOptions) {
  // 链尾收官横幅动作：标记 Issue 完成 / 接力下一阶段 / 继续追问排障 / 核对剩余阶段并收尾。
  // 四个动作共用一把同步 ref 锁：state 异步批量更新挡不住同帧连点，只有 ref 拦得住。
  const [bannerBusy, setBannerBusy] = useState(false)
  const bannerBusyRef = useRef(false)
  const beginBannerAction = useCallback(() => {
    if (bannerBusyRef.current) return false
    bannerBusyRef.current = true
    setBannerBusy(true)
    return true
  }, [])
  const endBannerAction = useCallback(() => {
    bannerBusyRef.current = false
    setBannerBusy(false)
  }, [])
  const handleMarkIssueDone = useCallback(async () => {
    if (!beginBannerAction()) return false
    try {
      const ok = await updateWorkflow('done')
      if (ok) ui.toast.success('已标记 Issue 完成')
      else ui.toast.error('状态未更新：流转不合法或 Issue 不存在')
      return Boolean(ok)
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, updateWorkflow])
  // 待审查提醒确认前重核：取 Issue 最新状态与任务最新快照，避免陈旧面板误标完成
  const recheckReviewState = useCallback(async (): Promise<'ok' | 'changed' | 'error'> => {
    const [next, latest] = await Promise.all([refreshIssue(true), bridge.tasks.get(rootId)])
    if (!next) return 'error'
    if (next.id !== issueId || next.taskId !== rootId || next.status !== 'in_review') return 'changed'
    if (!latest || latest.status !== 'done' || latest.runId !== rootTask.runId ||
        latest.endedAt !== rootTask.endedAt || latest.attempt !== rootTask.attempt) return 'changed'
    return 'ok'
  }, [refreshIssue, issueId, rootId, rootTask.runId, rootTask.endedAt, rootTask.attempt])
  const handleRelayNext = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(rootId, '确认进入下一阶段，请按计划继续推进。', { relay: true, wait: false })
      if (!res.ok) {
        ui.toast.error(`接力失败：${res.error ?? '未知错误'}`)
        return
      }
      onSentFollowUp()
      refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  const handleCheckRemaining = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(rootId, RELAY_CHECK_REMAINING_PROMPT, { wait: false })
      if (!res.ok) {
        ui.toast.error(`追问发送失败：${res.error ?? '未知错误'}`)
        return
      }
      onSentFollowUp()
      refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  const handleRelayFromContext = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(
        rootId,
        '当前会话上下文占用较高，请核对本阶段是否已完成；若本阶段尚未完成且已有新进展、上下文确实紧张，可换会话同阶段续做，否则按阶段状态正常推进或收尾。',
        { relay: true, wait: false }
      )
      if (!res.ok) {
        ui.toast.error(`接力失败：${res.error ?? '未知错误'}`)
        return
      }
      ui.toast.info('已发起核对接力请求，将由后端判断当前阶段状态后再决定续做或接力')
      onSentFollowUp()
      void refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  const handleFocusComposer = useCallback(() => {
    document.querySelector<HTMLTextAreaElement>('.wb-stage .followup textarea')?.focus()
  }, [])

  return { bannerBusy, handleMarkIssueDone, recheckReviewState, handleRelayNext, handleCheckRemaining, handleRelayFromContext, handleFocusComposer }
}
