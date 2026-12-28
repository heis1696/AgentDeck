// 审核与评论接线（index.ts 中 runner.attachIssueOps 的 reviewStatus / addIssueComment 段落搬迁）。
// store / agents / issueStore 是 index.ts 会重新赋值的模块级变量：经取值函数在调用时读取；
// issueRelay 与 publishIssueUpdate 由入口装配后按值传入（其内部闭包同样经入口读模块变量）。
import { deriveWorkspaceKeySync } from '../../shared/team-evolution'
import type { Task } from '../../shared/types'
import type { ReviewActionMeta } from '../../shared/dispatch-identity'
import type { Agent } from '../agents'
import type { IssueCommentLike } from '../delegate'
import type { IssueStore } from '../issue-store'
import { relayIssueCommentOrEvent, type IssueRelayChannels } from '../issue-relay'
import type { TaskStore } from '../store'
import { recordWorkerReviewSafely, type WorkerReviewStore } from '../team-evolution'

export interface IssueOpsWiring {
  reviewStatus: (childId: string, verdict: 'pass' | 'fail', note?: string, meta?: ReviewActionMeta) => void
  addIssueComment: (issueId: string, text: string) => IssueCommentLike | null
}

export function createIssueOpsWiring(deps: {
  getStore: () => TaskStore
  getAgents: () => Agent[]
  getIssueStore: () => IssueStore
  workerReviewStore: WorkerReviewStore
  issueRelay: IssueRelayChannels
  publishIssueUpdate: (task: Task | null) => void
}): IssueOpsWiring {
  return {
    reviewStatus: (childId, verdict, note, meta) => {
      const child = deps.getStore().get(childId)
      if (!child) return
      if (child.agentId) {
        const parent = child.parentTaskId ? deps.getStore().get(child.parentTaskId) : undefined
        const workerAgent = deps.getAgents().find((a) => a.id === child.agentId)
        const wsKey = deriveWorkspaceKeySync(parent?.workdir || child.workdir, child.worktree?.repoDir)
        recordWorkerReviewSafely(deps.workerReviewStore, {
          leaderId: parent?.agentId ?? '',
          workerId: child.agentId,
          workerName: workerAgent?.name ?? child.backend,
          childTaskId: child.id,
          childTitle: child.title,
          ...(wsKey ? { workspaceKey: wsKey } : {}),
          verdict,
          ...(note ? { note } : {}),
          ...(child.thinking ? { thinking: child.thinking } : {}),
          ...(child.worktree ? { isolatedWorktree: true } : {}),
          ...(meta ? { meta } : {})
        })
      }
      if (!child.issueId) return
      // 机器收口通道：审核裁决直达终态/受阻，不走人工流转矩阵
      deps.getIssueStore().settleWorkflow(child.issueId, verdict === 'pass' ? 'done' : 'blocked')
      if (note) {
        // 审核备注走统一中继：评论未送达（Issue 不存在）降级为子任务事件留痕
        relayIssueCommentOrEvent(deps.issueRelay, {
          issueId: child.issueId,
          taskId: childId,
          comment: `审核${verdict === 'pass' ? '通过' : '退回'}：${note}`,
          fallbackEventText: `⚠ 审核评论未送达（Issue 不存在）；审核${verdict === 'pass' ? '通过' : '退回'}：${note}`,
          author: { type: 'agent', id: 'reviewer' }
        })
      }
      deps.publishIssueUpdate(child)
    },
    addIssueComment: (issueId, text) => {
      return deps.getIssueStore().addComment(issueId, text, { type: 'agent', id: 'relay' })
    }
  }
}
