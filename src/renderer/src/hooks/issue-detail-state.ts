// Issue 详情状态机（纯函数层）：全读、推送直用、评论按版本按需单飞与竞态守卫。
// useIssueDetails 负责发起 IO 与订阅，本模块只做状态结算，全部竞态规则可独立测试。
import type { IssueUpdate } from '../../../shared/contracts'
import type { Comment, Issue, Run } from '../../../shared/types'

/** 空评论在 commentsVersion 契约下的固定版本号。 */
export const EMPTY_COMMENTS_VERSION = '0'

/** 视图态 + 推送治理簿记；簿记字段不参与渲染。 */
export interface IssueDetailState {
  scope: string
  issue: Issue | null
  comments: Comment[]
  runs: Run[]
  loading: boolean
  error: string | null
  // —— 环境级簿记（跨 Issue 切换保留：推送通道与 revision 都属于主进程会话而非单个 Issue）
  /** 本次会话是否见过任何 issues:updated 推送（无推送旧环境据此降级回 refreshKey 全读）。 */
  everSeenPush: boolean
  /** 最近一次应用的推送是否缺省 commentsVersion（旧主进程无法按版本跟踪评论，同样降级全读）。 */
  lastPushMissingVersion: boolean
  /** 已应用的最大推送 revision（主进程全局自增；跨 Issue 守卫乱序与迟到回放）。 */
  lastRevision: number | null
  // —— 评论版本簿记
  /** 最近推送声明的评论版本。旧主进程缺版本时，用推送序号合并在途重读。 */
  commentsDesiredVersion: string | null
  /** 当前 comments 已归属的版本；null=未知（非空评论的全读无法归属，由首次推送校验）。 */
  commentsAttributedVersion: string | null
  commentsInFlight: { seq: number; version: string } | null
  /** 刚失败过的版本：抑制 effect 内同步重试风暴，下一条推送或显式刷新重新放开。 */
  lastFailedCommentsVersion: string | null
  // —— 全读簿记：序号判废晚回包；读期间送达的推送缓冲，落地时覆盖读快照
  liveReadSeq: number
  /** 全读在途：评论按版本拉取推迟到读落地（归属版本在读落地前不可知）。 */
  readInFlight: boolean
  // 只在全读期间按 run.id 保留最新增量，避免保留多份完整 Issue。
  pushedRuns: Map<string, Run> | null
  // —— 工作流操作簿记：操作起点到回包之间若应用过推送，回包不覆盖更新的推送数据
  liveWorkflowSeq: number
  pushCountAtWorkflowStart: number
  pushAppliedCount: number
}

export function createIssueDetailState(scope: string): IssueDetailState {
  return {
    scope,
    issue: null,
    comments: [],
    runs: [],
    loading: true,
    error: null,
    everSeenPush: false,
    lastPushMissingVersion: false,
    lastRevision: null,
    commentsDesiredVersion: null,
    commentsAttributedVersion: null,
    commentsInFlight: null,
    lastFailedCommentsVersion: null,
    // 序号从 1 起（调用方 ++ref 生成），0 即「无在途」哨兵，scope 切换复用。
    liveReadSeq: 0,
    readInFlight: false,
    pushedRuns: null,
    liveWorkflowSeq: 0,
    pushCountAtWorkflowStart: 0,
    pushAppliedCount: 0
  }
}

export type IssueDetailAction =
  | { type: 'scope'; issueId: string }
  | { type: 'readStart'; seq: number; silent: boolean }
  | { type: 'readLanded'; seq: number; issue: Issue | null; comments: Comment[]; runs: Run[] }
  | { type: 'readFailed'; seq: number; message: string }
  | { type: 'push'; payload: IssueUpdate }
  | { type: 'commentsStart'; seq: number; version: string }
  | { type: 'commentsLanded'; seq: number; comments: Comment[] }
  | { type: 'commentsFailed'; seq: number; message: string }
  | { type: 'workflowStart'; seq: number }
  | { type: 'workflowLanded'; seq: number; issue: Issue | null }
  | { type: 'workflowFailed'; seq: number; message: string }

/** 推送里的 run 合并进历史：同 id 覆盖（保留旧历史），缺失追加；startedAt 降序，缺省按 0（与主进程读索引一致）。 */
export function mergeRuns(runs: Run[], run: Run): Run[] {
  const index = runs.findIndex((item) => item.id === run.id)
  const next = index >= 0 ? runs.map((item, i) => (i === index ? run : item)) : [...runs, run]
  return sortRunsDesc(next)
}

function sortRunsDesc(runs: Run[]): Run[] {
  // 与 IssueStore 读索引的比较器保持一致（startedAt ?? 0），全读落地后的顺序与主进程返回一致，不产生视觉抖动。
  return [...runs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
}

/** 返回当前应发起的评论拉取版本；null 表示无需拉取。 */
export function pendingCommentsFetch(state: IssueDetailState): string | null {
  if (state.issue === null) return null // Issue 已删除，评论随之清空
  if (state.readInFlight) return null // 全读在途：评论归属版本要等读落地才能判定，推迟
  const want = state.commentsDesiredVersion
  if (want === null) return null
  if (state.commentsAttributedVersion === want) return null // 已归属，无需重读
  if (state.commentsInFlight) return null // 单飞：任意版本在途都不并发第二飞；落地后由 effect 依据最新期望版本续拉
  if (state.lastFailedCommentsVersion === want) return null // 该版本刚失败，等待下一条推送或显式刷新重试
  return want
}

/** refreshKey 变化是否已被推送流覆盖：推送存活且评论版本可用时，任务状态/结果变化会随 issues:updated 到达。 */
export function refreshKeyCoveredByPushes(state: IssueDetailState): boolean {
  return state.everSeenPush && !state.lastPushMissingVersion
}

export function reduceIssueDetail(state: IssueDetailState, action: IssueDetailAction): IssueDetailState {
  switch (action.type) {
    case 'scope': {
      if (action.issueId === state.scope) return state
      return {
        ...createIssueDetailState(action.issueId),
        // 环境级簿记跨 Issue 保留：推送通道存活性与 revision 全局单调性属于主进程会话
        everSeenPush: state.everSeenPush,
        lastPushMissingVersion: state.lastPushMissingVersion,
        lastRevision: state.lastRevision,
        pushAppliedCount: state.pushAppliedCount
        // liveReadSeq/liveWorkflowSeq 复位为 0 哨兵：上一个 Issue 的在途全读/操作回包全部判废
      }
    }
    case 'readStart': {
      return { ...state, liveReadSeq: action.seq, readInFlight: true, pushedRuns: null, commentsInFlight: null, loading: action.silent ? state.loading : true }
    }
    case 'readLanded': {
      if (action.seq !== state.liveReadSeq) return state // 晚回包 / 已被新读或 scope 切换判废
      // 空评论可按契约归属 '0'（快照时刻成立）；非空评论无法在渲染层计算归属版本，留待推送校验。
      const base: IssueDetailState = {
        ...state,
        readInFlight: false,
        pushedRuns: null,
        loading: false,
        error: null,
        lastFailedCommentsVersion: null,
        commentsAttributedVersion: action.comments.length === 0 ? EMPTY_COMMENTS_VERSION : null
      }
      if (!state.pushedRuns) {
        // 全读开始前已知的版本由本次读取覆盖。
        return { ...base, issue: action.issue, comments: action.comments, runs: sortRunsDesc(action.runs),
          commentsAttributedVersion: state.commentsDesiredVersion ?? base.commentsAttributedVersion }
      }
      const runs = new Map(action.runs.map(run => [run.id, run]))
      for (const [id, run] of state.pushedRuns) runs.set(id, run)
      return { ...base, comments: action.comments, runs: sortRunsDesc([...runs.values()]) }
    }
    case 'readFailed': {
      if (action.seq !== state.liveReadSeq) return state
      return { ...state, readInFlight: false, pushedRuns: null, loading: false, error: action.message }
    }
    case 'push': {
      const payload = action.payload
      if (payload.issueId !== state.scope) return state
      // revision 全局自增：迟到回放与重复广播（≤ 已应用）直接丢弃
      if (typeof payload.revision === 'number' && state.lastRevision !== null && payload.revision <= state.lastRevision) return state
      let next: IssueDetailState = {
        ...state,
        everSeenPush: true,
        lastPushMissingVersion: payload.commentsVersion === undefined,
        lastRevision: typeof payload.revision === 'number' ? payload.revision : state.lastRevision,
        commentsDesiredVersion: payload.commentsVersion ?? `legacy:${state.pushAppliedCount + 1}`,
        pushAppliedCount: state.pushAppliedCount + 1,
        pushedRuns: state.readInFlight ? new Map(state.pushedRuns) : null,
        // 推送即权威最新数据；同时放开刚失败版本的评论重试（下一条推送不再被抑制）
        error: null,
        lastFailedCommentsVersion: null
      }
      if (payload.issue === null) {
        // 删除：清空详情（空 run 保留历史的对称面：删除连历史一起清；同包 run 不复活已删 Issue）
        next = { ...next, issue: null, comments: [], runs: [], loading: false, readInFlight: false,
          liveReadSeq: 0, commentsInFlight: null, pushedRuns: null, commentsAttributedVersion: null, commentsDesiredVersion: null }
      } else {
        next = { ...next, issue: payload.issue }
        if (payload.commentsVersion === EMPTY_COMMENTS_VERSION) {
          next.comments = state.comments.length ? [] : state.comments
          next.commentsAttributedVersion = EMPTY_COMMENTS_VERSION
        }
        if (payload.run && payload.run.issueId === state.scope) {
          next.pushedRuns?.set(payload.run.id, payload.run)
          next.runs = mergeRuns(state.runs, payload.run)
        }
      }
      return next
    }
    case 'commentsStart': {
      return { ...state, commentsInFlight: { seq: action.seq, version: action.version } }
    }
    case 'commentsLanded': {
      const inFlight = state.commentsInFlight
      if (inFlight?.seq !== action.seq) return state // 被更新单飞替代 / scope 切换判废
      if (!state.issue || state.commentsDesiredVersion !== inFlight.version) return { ...state, commentsInFlight: null }
      // 成功落地即恢复：清掉上一轮读/评论失败的过期报错
      return { ...state, commentsInFlight: null, comments: action.comments, commentsAttributedVersion: inFlight.version, error: null }
    }
    case 'commentsFailed': {
      const inFlight = state.commentsInFlight
      if (inFlight?.seq !== action.seq) return state
      if (state.commentsDesiredVersion !== inFlight.version) return { ...state, commentsInFlight: null }
      return {
        ...state,
        commentsInFlight: null,
        error: action.message,
        lastFailedCommentsVersion: inFlight.version
      }
    }
    case 'workflowStart': {
      return { ...state, liveWorkflowSeq: action.seq, pushCountAtWorkflowStart: state.pushAppliedCount }
    }
    case 'workflowLanded': {
      if (action.seq !== state.liveWorkflowSeq) return state // 已被更新的操作判废 / scope 切换
      if (action.issue === null) return state // 未知 Issue：保持现状（契约与旧实现一致）
      if (state.pushAppliedCount !== state.pushCountAtWorkflowStart) return state // 操作期间推送已落地，回包是旧快照，不覆盖
      return { ...state, issue: action.issue, error: null }
    }
    case 'workflowFailed': {
      if (action.seq !== state.liveWorkflowSeq) return state
      return { ...state, error: action.message }
    }
    default:
      return state
  }
}
