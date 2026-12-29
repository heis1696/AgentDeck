import { useCallback, useEffect, useReducer, useRef } from 'react'
import { bridge } from '../api'
import type { IssueStatus } from '../../../shared/types'
import { createIssueDetailState, pendingCommentsFetch, reduceIssueDetail, refreshKeyCoveredByPushes } from './issue-detail-state'

export function useIssueDetails(issueId: string, refreshKey: string) {
  const [state, dispatch] = useReducer(reduceIssueDetail, issueId, createIssueDetailState)
  // 任务隔离：issueId 跟着任务走（缺省 `iss_<taskId>`），而任务详情是同一个实例复用的。
  // 渲染期结算掉上一个 Issue 的详情，避免切任务那一帧拿 A 的 identifier/评论/报告去渲染 B 的头部与动态；
  // 在途请求由 readSeq/操作序号判废，旧响应不会落地。refreshKey 变化由推送流吸收（见 refreshKeyCoveredByPushes）。
  if (state.scope !== issueId) dispatch({ type: 'scope', issueId })

  const issueIdRef = useRef(issueId)
  issueIdRef.current = issueId
  const readSeqRef = useRef(0)
  const commentsFetchSeqRef = useRef(0)
  const workflowSeqRef = useRef(0)

  // 全量三读：首次进入 / 显式 refreshIssue / 降级场景（无推送或推送缺评论版本的旧环境）共用。
  const refresh = useCallback(async (silent = false) => {
    if (issueIdRef.current !== issueId) return null
    const seq = ++readSeqRef.current
    const scope = issueId
    dispatch({ type: 'readStart', seq, silent })
    try {
      const [nextIssue, nextComments, nextRuns] = await Promise.all([bridge.issues.get(scope), bridge.issues.comments(scope), bridge.issues.runs(scope)])
      dispatch({ type: 'readLanded', seq, issue: nextIssue, comments: nextComments, runs: nextRuns })
      return nextIssue
    } catch (cause) {
      dispatch({ type: 'readFailed', seq, message: cause instanceof Error ? cause.message : String(cause) })
      return null
    }
  }, [issueId])

  useEffect(() => {
    void refresh(false)
    const off = bridge.issues.onUpdated?.((payload) => {
      // 后续更新直接消费推送载荷（issue/run/删除清空），不再回源重取三份 IPC。
      if (payload.issueId === issueIdRef.current) dispatch({ type: 'push', payload })
    })
    return () => {
      off?.()
      // 卸载或切 Issue：判废在途全读/评论/操作回包（新 scope 挂载后重新发起）。
      ++readSeqRef.current
      ++commentsFetchSeqRef.current
      ++workflowSeqRef.current
    }
  }, [state.scope, refresh])

  // 评论按版本按需单飞：推送声明的 commentsVersion 变化才拉取；请求在途时合并到最新版本，落地后若又变化只补一轮。
  useEffect(() => {
    const want = pendingCommentsFetch(state)
    if (want === null) return
    const seq = ++commentsFetchSeqRef.current
    const scope = state.scope
    dispatch({ type: 'commentsStart', seq, version: want })
    bridge.issues.comments(scope).then(
      (comments) => dispatch({ type: 'commentsLanded', seq, comments }),
      (cause) => dispatch({ type: 'commentsFailed', seq, message: cause instanceof Error ? cause.message : String(cause) })
    )
  }, [state])

  const previous = useRef({ issueId, refreshKey })
  useEffect(() => {
    const prior = previous.current
    previous.current = { issueId, refreshKey }
    if (prior.issueId !== issueId || prior.refreshKey === refreshKey) return
    // 推送流存活且评论版本可用时，状态/结果变化会随 issues:updated 到达，refreshKey 变化不再触发全读；
    // 无推送旧环境、或推送存在但缺评论版本的旧主进程，降级为旧行为（静默全读）。
    if (refreshKeyCoveredByPushes(state)) return
    void refresh(true)
  }, [issueId, refreshKey, refresh, state.everSeenPush, state.lastPushMissingVersion])

  const updateWorkflow = useCallback((status: IssueStatus) => {
    if (issueIdRef.current !== issueId) return Promise.resolve(null)
    const seq = ++workflowSeqRef.current
    dispatch({ type: 'workflowStart', seq })
    const scope = issueId
    return bridge.issues.update(scope, { status }).then((next) => {
      // 操作自身的广播推送可能先于回包到达（pushAppliedCount 已变化），此时以推送为准，回包不覆盖。
      dispatch({ type: 'workflowLanded', seq, issue: next })
      return next
    }).catch((cause) => {
      dispatch({ type: 'workflowFailed', seq, message: cause instanceof Error ? cause.message : String(cause) })
      return null
    })
  }, [issueId])

  return { issue: state.issue, comments: state.comments, runs: state.runs, loading: state.loading, error: state.error, refreshIssue: refresh, updateWorkflow }
}
